%
(FIRST CUTS - A SHORT PROGRAM TO LEARN FROM)
(STOCK X0 Y0 W80 L60 T12)
(TOOL T1 FLAT D6)
(TOOL T2 VBIT D8 A90)

G21 G90 G17 G94     (millimetres, absolute, XY plane)
T1 M6               (load the 6 mm end mill)
S8000 M3            (spindle on)

(A straight slot)
G0 Z5
G0 X10 Y12
G1 Z-2 F200         (plunge slowly)
G1 X70 F700         (cut along X)
G0 Z5

(An S-shaped slot made of two arcs)
G0 X20 Y36
G1 Z-2 F200
G2 X40 Y36 I10 J0 F600
G3 X60 Y36 I10 J0
G0 Z5
M5

(Engrave a frame with the V-bit)
T2 M6
S10000 M3
G0 Z5
G0 X5 Y5
G1 Z-0.8 F150
G1 X75 F800
G1 Y55
G1 X5
G1 Y5
G0 Z5
M5

G28
M30
%
