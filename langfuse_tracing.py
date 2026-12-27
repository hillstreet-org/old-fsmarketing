"""Langfuse tracing for render jobs and API requests."""

import os

from langfuse import Langfuse

_enabled = False
_langfuse = None


def initialize_langfuse(environ=None):
    global _enabled, _langfuse
    env = os.environ if environ is None else environ
    public_key = env.get("LANGFUSE_PUBLIC_KEY", "")
    secret_key = env.get("LANGFUSE_SECRET_KEY", "")
    host = env.get("LANGFUSE_BASE_URL", "https://us.cloud.langfuse.com")
    if not public_key or not secret_key:
        return False
    try:
        _langfuse = Langfuse(public_key=public_key, secret_key=secret_key, host=host)
    except Exception:
        _langfuse = None
        return False
    _enabled = True
    return True


def enabled():
    return _enabled


def client():
    return _langfuse


class _Trace:
    def __init__(self, name, *, id=None, user_id=None, session_id=None, metadata=None, input=None):
        self._span = None
        self._trace_id = id
        trace_context = {"id": id} if id else None
        if _enabled:
            self._span = _langfuse.start_span(
                name=name,
                trace_context=trace_context,
                input=input,
                metadata=metadata or {},
            )

    def span(self, name, *, input=None, metadata=None):
        if not _enabled or self._span is None:
            return None
        trace_context = {"id": self._trace_id} if self._trace_id else None
        return _langfuse.start_span(
            name=name,
            trace_context=trace_context,
            input=input,
            metadata=metadata or {},
        )

    def update(self, **kwargs):
        if self._span:
            try:
                self._span.update_trace(**kwargs)
            except Exception:
                pass


def trace(name, *, id=None, user_id=None, session_id=None, metadata=None, input=None):
    if not _enabled:
        return None
    return _Trace(
        name,
        id=id,
        user_id=user_id,
        session_id=session_id,
        metadata=metadata or {},
        input=input,
    )


def capture_error(span_or_trace, error):
    if not _enabled or span_or_trace is None:
        return
    try:
        span_or_trace.update(level="ERROR", status_message=str(error)[:400])
    except Exception:
        pass


def flush():
    if _enabled:
        try:
            _langfuse.flush()
        except Exception:
            pass


def shutdown():
    if _enabled:
        try:
            _langfuse.shutdown()
        except Exception:
            pass
