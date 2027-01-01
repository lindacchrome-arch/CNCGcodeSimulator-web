%
(Threaded stud: turn, groove a run-out, then cut an M24 x 3 thread)
(STOCK BAR D36 L70 F1)
(TOOL T1 TURN R0.4)
(TOOL T2 GROOVE W4)
(TOOL T3 THREAD A60)

G21 G18 G90 G95
T0101
G97 S900 M3

(Face)
G0 X40 Z0
G1 X-0.8 F0.12
G0 Z2
G0 X37

(Rough the thread diameter with a canned cycle)
G90 X32 Z-32 F0.2
X28
X24.4
(Finish with a small chamfer)
G0 X19.6 Z1
G1 X24 Z-1.2 F0.1
G1 Z-32
G1 X34
G1 X36 Z-33
G0 X60 Z20

(Run-out groove)
T0202
G97 S600 M3
G0 X38 Z-32
G1 X19.5 F0.06
G0 X38

(Thread: P and Q are in microns, F is the pitch)
T0303
G97 S500 M3
G0 X60 Z20
G0 X40 Z6
G76 P020060 Q60 R0.05
G76 X20.32 Z-30 P1840 Q450 F3

G0 X60 Z20
M5
G28 U0 W0
M30
%
