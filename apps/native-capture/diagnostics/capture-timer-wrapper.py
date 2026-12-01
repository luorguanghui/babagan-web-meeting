"""Run a diagnostic copy of the GStreamer entry point with a scoped timer request."""

import ctypes
import json
import os
from pathlib import Path
import runpy
import sys


def report(path, event, **fields):
    if not path:
        return
    try:
        with open(path, 'a', encoding='utf-8') as stream:
            stream.write(json.dumps({'event': event, 'pid': os.getpid(), **fields}, separators=(',', ':')) + '\n')
    except OSError:
        print('Could not write capture timer diagnostic status.', file=sys.stderr)


def run(arguments, environ):
    real_script = environ.get('BABAGAN_TEST_REAL_GSTREAMER_SCRIPT')
    if not real_script:
        raise SystemExit('Set BABAGAN_TEST_REAL_GSTREAMER_SCRIPT for the capture timer diagnostic.')
    script = Path(real_script).resolve()
    if not script.is_file() or script == Path(__file__).resolve():
        raise SystemExit('Specify the real GStreamer sender script, excluding this diagnostic wrapper.')

    encoded = arguments == ['--encoded-desktop']
    requested = encoded and os.name == 'nt' and environ.get('BABAGAN_TEST_ENCODED_TIMER_PERIOD_MS') == '1'
    status_path = environ.get('BABAGAN_TEST_TIMER_REPORT')
    time_end_period = None
    begin_result = None
    timer_error = None
    if requested:
        try:
            winmm = ctypes.WinDLL('winmm.dll', winmode=0x00000800)
            begin = winmm.timeBeginPeriod
            end = winmm.timeEndPeriod
            for function in (begin, end):
                function.argtypes = (ctypes.c_uint,)
                function.restype = ctypes.c_uint
            begin_result = begin(1)
            if begin_result == 0:
                time_end_period = end
        except (AttributeError, OSError) as error:
            timer_error = type(error).__name__

    previous_argv = sys.argv
    try:
        report(status_path, 'timer-start', encodedDesktop=encoded, requested=requested,
               activated=time_end_period is not None, beginResult=begin_result, error=timer_error)
        sys.argv = [str(script), *arguments]
        runpy.run_path(str(script), run_name='__main__')
    finally:
        sys.argv = previous_argv
        if time_end_period is not None:
            try:
                result = time_end_period(1)
            except OSError as error:
                report(status_path, 'timer-end', endResult=None, error=type(error).__name__)
            else:
                report(status_path, 'timer-end', endResult=result)


if __name__ == '__main__':
    run(sys.argv[1:], os.environ)
