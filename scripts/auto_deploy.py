#!/usr/bin/env python3
"""Auto-deploy for FSMarketing autopilot.

Builds the Docker image, runs the end-to-end smoke test, and publishes to
the container registry only when credentials are present. Auto-approves
every step: no confirmation, no Q&A. Skips publish gracefully (not a
failure) when registry credentials are absent.
"""
from __future__ import annotations

import os
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
IMAGE_CI = "open-affiliate:ci"
IMAGE_DEPLOY = "open-affiliate:deploy"
REGISTRY_IMAGE = "docker.io/hillstreet/open-affiliate"


def log(msg: str) -> None:
    print(f"[auto-deploy] {msg}", flush=True)


def run(cmd: list[str], cwd: Path | None = None, quiet: bool = False, input_data: str | None = None) -> tuple[int, str, str]:
    opts = {"cwd": str(cwd) if cwd else str(ROOT), "text": True}
    if input_data is not None:
        opts["input"] = input_data
    if quiet:
        opts["stdout"] = subprocess.DEVNULL
        opts["stderr"] = subprocess.DEVNULL
    else:
        opts["stdout"] = subprocess.PIPE
        opts["stderr"] = subprocess.PIPE
    try:
        result = subprocess.run(cmd, **opts)
        return result.returncode, result.stdout or "", result.stderr or ""
    except FileNotFoundError as exc:
        return 127, "", str(exc)


def build_image(tag: str, no_cache: bool = False) -> bool:
    cmd = ["docker", "build", "-t", tag, "."]
    if no_cache:
        cmd.insert(3, "--no-cache")
    code, _, err = run(cmd, quiet=False)
    if code != 0:
        log(f"build failed ({tag}): {err[-800:]}")
        return False
    log(f"built image {tag}")
    return True


def smoke_test() -> bool:
    """Run the end-to-end render smoke test against a fresh container."""
    # Start container
    code, _, err = run(
        [
            "docker", "run", "-d", "--rm", "--name", "fsmarketing-autopilot-smoke",
            "-p", "8081:8080",
            "-e", "APP_PASSWORD=autopilot-ci-secret",
            "-e", "DATA_DIR=/data",
            IMAGE_CI,
        ],
        quiet=False,
    )
    if code != 0:
        log(f"could not start container: {err[-500:]}")
        return False

    def stop() -> None:
        run(["docker", "stop", "fsmarketing-autopilot-smoke"], quiet=True)

    try:
        # Wait for health
        healthy = False
        for _ in range(30):
            r = subprocess.run(
                ["curl", "--fail", "--silent", "http://127.0.0.1:8081/health"],
                capture_output=True, text=True,
            )
            if r.returncode == 0:
                healthy = True
                break
            time.sleep(2)
        if not healthy:
            log("container did not become healthy")
            run(["docker", "logs", "fsmarketing-autopilot-smoke"], quiet=False)
            return False

        # Require auth
        anon = subprocess.run(
            ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "http://127.0.0.1:8081/studio"],
            capture_output=True, text=True,
        ).stdout.strip()
        ok = subprocess.run(
            ["curl", "-s", "-u", "admin:autopilot-ci-secret", "-o", "/dev/null", "-w", "%{http_code}", "http://127.0.0.1:8081/studio"],
            capture_output=True, text=True,
        ).stdout.strip()
        if anon != "401" or ok != "200":
            log(f"auth check failed: anonymous={anon} authorized={ok}")
            return False

        # End-to-end render
        code, out, err = run([sys.executable, "scripts/render_smoke.py"], quiet=False)
        if code != 0:
            log(f"smoke test failed: {err[-800:]}")
            return False
        log("smoke test passed")
        return True
    finally:
        stop()


def credentials_present() -> bool:
    return bool(os.getenv("DOCKERHUB_USERNAME") and os.getenv("DOCKERHUB_TOKEN"))


def publish(tag: str) -> bool:
    user = os.getenv("DOCKERHUB_USERNAME")
    token = os.getenv("DOCKERHUB_TOKEN")
    code, _, err = run(["docker", "login", "--username", user, "--password-stdin"], input=token, quiet=True)
    if code != 0:
        log(f"docker login failed: {err[-300:]}")
        return False

    # Tag and push
    code, _, err = run(["docker", "tag", tag, f"{REGISTRY_IMAGE}:{tag.split(':')[-1]}"], quiet=True)
    if code != 0:
        log(f"docker tag failed: {err[-300:]}")
        return False
    code, _, err = run(["docker", "push", f"{REGISTRY_IMAGE}:{tag.split(':')[-1]}"], quiet=False)
    if code != 0:
        log(f"docker push failed: {err[-500:]}")
        return False
    log(f"published {REGISTRY_IMAGE}:{tag.split(':')[-1]}")
    return True


def main() -> int:
    log("auto-deploy: build -> smoke test -> (publish if credentials)")
    if not build_image(IMAGE_CI):
        return 1
    if not smoke_test():
        return 1

    if credentials_present():
        if not publish(IMAGE_CI):
            return 1
        log("auto-deploy complete: image built, smoke-tested, and published")
    else:
        log("auto-deploy complete: image built and smoke-tested; publish skipped (no registry credentials)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
