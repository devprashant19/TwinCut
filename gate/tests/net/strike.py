"""Kills a process right before or right after it asks its kernel for something: strike.py PID CALL before|after."""
import ctypes, os, struct, sys
# Calls of x86-64. What was read is taken from the socket by a call of its own, which has the flag MSG_TRUNC.
number, flag = {"write": (18, 0), "send": (44, 0), "take": (45, 0x20), "ask": (46, 0), "hear": (47, 0), "let-in": (288, 0)}[sys.argv[2]]
ATTACH, REGISTERS, NEXT, ALL = 16, 12, 24, 0x40000000
libc = ctypes.CDLL(None, use_errno=True); libc.ptrace.argtypes = [ctypes.c_long, ctypes.c_long, ctypes.c_void_p, ctypes.c_void_p]
pid, before, inside, registers = int(sys.argv[1]), sys.argv[3] == "before", False, ctypes.create_string_buffer(216)
def do(what, to=None):
    if libc.ptrace(what, pid, None, to): sys.exit(os.strerror(ctypes.get_errno()))
do(ATTACH); os.waitpid(pid, ALL)
while True:
    do(NEXT); os.waitpid(pid, ALL); do(REGISTERS, ctypes.addressof(registers)); inside = not inside; r = struct.unpack("27Q", registers.raw)
    if r[15] == number and r[7] & flag == flag and inside == before: break
os.kill(pid, 9); os.waitpid(pid, ALL)
