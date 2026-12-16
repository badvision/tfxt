* = $0800
lda #$00
sta $C004
jsr RB
bcs E1
lda #$01
sta $C005
jsr RB
bcs E2
lda #$00
sta $C004
lda #$01
sta $C005
lda #$AA
sta $3000
lda #$00
sta $C004
lda #$42
sta $60
OK: jmp OK
E1: lda #$E1
sta $60
jmp OK
E2: lda #$E2
sta $60
jmp OK
RB: jsr $BF00
!byte $80
!word RBP
rts
RBP: !byte 3
!byte $60
!word $2000
!word $0000
