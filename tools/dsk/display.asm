; ============================================================================
; tfxt DSK export - 6502 display program (ProDOS .SYSTEM auto-run file)
; Design: docs/DSK_EXPORT.md (sections 2/3/6). Build: acme -f plain
;
; Shipped path (B): a clean ProDOS volume (tools/dsk/mk-volume.mjs) whose root
; holds only the ProDOS system file + this .SYSTEM file + the frame data.
; ProDOS auto-runs the first non-ProDOS .SYSTEM in root at the directory
; entry's load address ($6000), clear of $2000-$5FFF (frames) and $400-$BFF
; (text). Frame data is pulled with the real ProDOS MLI: JSR $BF00, command
; $80 READ_BLOCK, param list {count=3, unit, buffer, block} (TechRef 4.7.1);
; unit $60 = slot 6 drive 1 (Apple2TS / ScullinSteel / real-hw Disk II). On
; slot 6 jace's CardDiskII does nothing for firmware — $BF00 is ProDOS's own
; code — so this is the same path real hardware takes. Must fit in 1024 bytes
; (a sapling TFXT.SYSTEM; the self-relocation copies $2000-$2400).
;
; Flow:
;   1. MLI READ header (block 1) -> $0200 (below the $0400 text screen so the
;      ROM banner stays visible during load; jace's boot watchdog cold-retries
;      when it can't see the banner, and the retries race the disk load)
;   2. per frame record: MLI-load main (RAMWRT off) and aux (RAMWRT on) to
;      the header-specified load addresses ($2000 / $4000)
;   3. ~0.3 s delay so the boot banner stays visible during load (sec 2.3)
;   4. mode-driven soft-switch setup (sec 6.5); 80STORE stays OFF so the
;      PAGE2 flip switches video (sec 5); PAGE2 off -> frame A
;   5. VBL-synced PAGE2 flip loop forever (sec 6.3): one soft-switch write
;      per field, zero per-field copying.
;
; The header 'switches' byte is RESERVED and ignored in v1; video setup is
; derived from the header 'mode' byte alone via MODETAB (sec 6.2/6.5 pin).
;
; Zero page (avoids boot/MLI-reserved $2B and $42-$49):
;   $50/$51  header record pointer
;   $52/$53  MLI buffer address     $54/$55  MLI block number
;   $56/$57  bytes remaining        $5C-$61  stashed aux fields
;   $62      frame counter
;   $63/$64  flip counter (16-bit, terminal-visible proof point)
;   $65      last PAGE2 state written (0 = off/frame A, 1 = on/frame B)
; ============================================================================

* = $6000

; Leading NOP: harmless placeholder. (It is also skipped by jace's slot-7
; boot0, which consumes block 0's first byte as the $C700 opcode fetch — the
; reference raw-image branch — but the shipped ProDOS path jumps straight here.)
        !byte $EA

START:
        ldx #$ff
        txs                     ; stack -> $01FF

        lda #$54                ; run-marker: proves execution reached here
        sta $300

        ; ProDOS auto-run loads this .SYSTEM at $2000 (it ignores the directory
        ; entry's load address), and frame A lands at $2000 — which would
        ; clobber the running code. Self-relocate $2000..PROG_END to $6000
        ; (free: clear of $400-$BFF text and $2000-$5FFF frames) and jump to
        ; the relocated AFTER (DSK_EXPORT path B, item 3).
        ldy #$00
        lda #$00
        sta $52
        lda #$20
        sta $53                 ; src = $2000
        lda #$00
        sta $58
        lda #$60
        sta $59                 ; dst = $6000
        lda #$00
        sta $56
        lda #$24
        sta $57                 ; end = $2400: copy 1024 bytes ($2000-$2400 ->
                                ; $6000-$6400; program is a <=1024 sapling)
REL:    lda ($52),y
        sta ($58),y
        inc $52
        bne REL_S
        inc $53
REL_S:  inc $58
        bne REL_C
        inc $59
REL_C:  lda $52
        cmp $56
        bne REL
        lda $53
        cmp $57
        bne REL
        lda #<AFTER
        sta $5A
        lda #$60
        sta $5B
        jmp ($5A)
AFTER:
        lda #$00
        sta $63
        sta $64
        sta $65

        ; ---- MLI READ: header (block 1) -> $0200 (free RAM, below text) ----
        lda #$00
        sta $52
        lda #$02
        sta $53                 ; buffer $0200
        lda #$01
        sta $54
        lda #$00
        sta $55                 ; block 1
        lda $BF30              ; DEVNUM: ProDOS boot unit (DSSSSDxx), grabbed
        sta PUNIT              ; early so later disk ops / chain loaders can't
        jsr MLIREAD            ; clobber it; used as the unit in every MLI call
        bcc HDR_OK
        jmp ERROR
HDR_OK:
        lda $0202               ; frameCount
        sta $62
        lda #$04
        sta $50                 ; record pointer = $0204
        lda #$02
        sta $51

FRAMELOOP:
        ; ---- stash aux fields of the record ($5C..$61) ----
        ldy #$06
        lda ($50),y
        sta $5C                 ; auxLoadAddr lo
        iny
        lda ($50),y
        sta $5D                 ; auxLoadAddr hi
        iny
        lda ($50),y
        sta $5E                 ; auxLen lo
        iny
        lda ($50),y
        sta $5F                 ; auxLen hi
        iny
        lda ($50),y
        sta $60                 ; auxDiskBlock lo
        iny
        lda ($50),y
        sta $61                 ; auxDiskBlock hi

        ; ---- load main: RAMWRT off -> lands in MAIN ----
        lda #$00
        sta $C004               ; RAMWRT off
        ldy #$00
        lda ($50),y
        sta $52                 ; mainLoadAddr lo
        iny
        lda ($50),y
        sta $53                 ; mainLoadAddr hi
        iny
        lda ($50),y
        sta $56                 ; mainLen lo
        iny
        lda ($50),y
        sta $57                 ; mainLen hi
        iny
        lda ($50),y
        sta $54                 ; mainDiskBlock lo
        iny
        lda ($50),y
        sta $55                 ; mainDiskBlock hi
        jsr LOADRUN
        bcc MAIN_OK
        jmp ERROR
MAIN_OK:
        ; ---- load aux (portable, sec 3.2): the real ProDOS MLI writes MAIN
        ; only, so RAMWRT-during-MLI is NOT relied on. Each 512-byte block is
        ; MLI'd into the main scratch $0800 (RAMWRT off), then copied to the
        ; aux target with RAMWRT on (lda abs,y / sta (dst),y). ----
        lda $5E
        ora $5F
        beq NOAUX
        lda $5C
        sta $58                 ; dst lo = aux target
        lda $5D
        sta $59
        lda #$00
        sta $52
        lda #$08
        sta $53                 ; src = scratch $0800
        lda $5E
        sta $56
        lda $5F
        sta $57                 ; len
        lda $60
        sta $54
        lda $61
        sta $55                 ; block
        jsr AUXRUN
        bcc AUX_OK
        jmp ERROR
AUX_OK:
NOAUX:

        ; ---- advance to next record (+13 bytes) ----
        clc
        lda $50
        adc #$0D
        sta $50
        lda $51
        adc #$00
        sta $51
        dec $62
        beq SETUP               ; all frames loaded
        jmp FRAMELOOP

ERROR:
        lda #$00
        sta $C004               ; RAMWRT off
        jmp ERROR               ; halt; banner untouched

SETUP:
        ; ---- boot-watchdog delay (sec 2.3): ~0.32 s, banner stays visible ----
        ldy #$00
DLY1:   ldx #$00
DLY2:   dex
        bne DLY2
        dey
        bne DLY1

        ; ---- clear video soft switches ----
        lda #$00
        sta $C056               ; HIRES off
        sta $C05F               ; DHIRES off
        sta $C052               ; MIXED off
        sta $C00C               ; 80COL off
        sta $C000               ; 80STORE off (PAGE2 flip needs this, sec 6.5)

        ; ---- mode-driven switch setup (sec 6.5 table, mode byte alone) ----
        ; Mask bits: bit0 TEXT, bit1 80COL, bit2 HIRES, bit3 DHIRES.
        ; TEXT needs an explicit off-write ($C050) for graphics modes: boot
        ; leaves TEXT on (banner), and modes.ts deriveMode treats any textOn
        ; frame as text mode regardless of HIRES/DHIRES.
        lda $0201               ; mode
        tax
        lda MODETAB,X
        tax                     ; X = switch mask
        txa
        and #$01
        beq TXT_OFF
        lda #$00
        sta $C051               ; TEXT on
        jmp TXT_DONE
TXT_OFF:
        lda #$00
        sta $C050               ; TEXT off
TXT_DONE:
        txa
        and #$02
        beq COL_DONE
        lda #$00
        sta $C00D               ; 80COL on
COL_DONE:
        txa
        and #$04
        beq HIRES_DONE
        lda #$00
        sta $C057               ; HIRES on
HIRES_DONE:
        txa
        and #$08
        beq DHIRES_DONE
        lda #$00
        sta $C05E               ; DHIRES on (on-address $C05E, sec 6.5)
DHIRES_DONE:
        lda #$00
        sta $C054               ; PAGE2 off -> showing frame A ($2000)

        ; ---- VBL-synced PAGE2 flip loop (sec 6.3), forever ----
FLIP:
        bit $C019               ; VBL query: bit7 = 1 active, 0 blanking
        bmi FLIP                ; wait for VBL start
        inc $63                 ; flip counter (proof point, sec 8.1)
        bne FLIPCTR
        inc $64
FLIPCTR:
        lda $63
        and #$01
        bne SHOWB
        sta $C054               ; PAGE2 off -> frame A ($2000)
        lda #$00
        sta $65
        jmp WAITACT
SHOWB:
        sta $C055               ; PAGE2 on  -> frame B ($4000)
        lda #$01
        sta $65
WAITACT:
        bit $C019
        bpl WAITACT             ; wait for active display
        jmp FLIP

; ---- MLI READ one 512-byte block: buffer $52/$53, block $54/$55 ----
; Real ProDOS MLI (TechRef 4.7.1): JSR $BF00, command $80 READ_BLOCK, then a
; 2-byte param-list pointer; returns at JSR+3 with carry set on error. Param
; list = {paramcount=3, unit, buffer lo/hi, block lo/hi}. Unit $60 = slot 6
; drive 1 (bit7 drive, bits6-4 slot). READ_BLOCK is file-independent: it reads
; one raw 512-byte block by number, so the header (block 1) and payload blocks
; named in the header records are read directly.
MLIREAD:
        lda $52
        sta PBUF
        lda $53
        sta PBUF+1
        lda $54
        sta PBLK
        lda $55
        sta PBLK+1
        jsr $BF00
        !byte $80         ; command = READ_BLOCK
        !word PLIST       ; param-list pointer
        rts

PLIST:
        !byte 3           ; param count
PUNIT:  !byte $60         ; unit: slot+drive, patched by the slot probe
PBUF:   !word $2000       ; data buffer (patched per call)
PBLK:   !word $0000       ; block number (patched per call)

; Reference: the jace slot-7 SmartPort MLI path was JSR $C70A with the
; $42-$47 ZP param block (ProdosDriver.prodosMLI, DSK_EXPORT.md §2.2/§3);
; dropped from the binary to stay <= 512 bytes. The shipped path is $BF00.

; ---- load $56/$57 bytes from disk into buffer $52/$53 ----
; One MLI READ per 512-byte block; buffer += $200, block += 1 each pass.
; A short final block is read as a full block. Carry set on MLI error.
LOADRUN:
        lda $56
        ora $57
        beq LRDONE              ; len = 0 -> nothing to read
LRTOP:
        lda $56
        ora $57
        bne LRTOP_NZ            ; len != 0 -> keep going
        clc                     ; len == 0 -> clean success return. The caller
        rts                     ; tests carry (bcc) for MLI error, so it must
LRTOP_NZ:                       ; be clear here; jumping to LRDONE instead
        lda $57                 ; would inherit the arithmetic carry (set) left
        cmp #$02                ; by the last sbc in LRBODY and read as an
        bcs LRBODY              ; error. (Also avoids the old spurious extra
        jsr MLIREAD             ; block read when len was an exact multiple.)
        bcs LRDONE
        rts                     ; carry clear; done
LRBODY:
        jsr MLIREAD
        bcs LRDONE
        clc
        lda $52
        adc #$00
        sta $52                 ; buffer += $200
        lda $53
        adc #$02
        sta $53
        inc $54
        bne LRDEC
        inc $55                 ; block += 1
LRDEC:
        sec
        lda $56
        sbc #$00
        sta $56                 ; len -= $200
        lda $57
        sbc #$02
        sta $57
        jmp LRTOP
LRDONE:
        rts
; ---- aux block loader: MLI one 512-byte block into scratch $0800 (RAMWRT
; off), then copy it to ($58) with RAMWRT on; advance dst/block/len. ----
AUXRUN:
        jsr MLIREAD
        bcs ARDONE
        lda #$01
        sta $C005               ; RAMWRT on
        ldy #$00
AR1:    lda $0800,y
        sta ($58),y
        iny
        bne AR1
        clc                     ; dst += $100 (first half done)
        lda $58
        adc #$00
        sta $58
        lda $59
        adc #$01
        sta $59
        ldy #$00
AR2:    lda $0900,y
        sta ($58),y
        iny
        bne AR2
        clc                     ; dst += $100 (second half done; +$200/block)
        lda $58
        adc #$00
        sta $58
        lda $59
        adc #$01
        sta $59
        lda #$00
        sta $C004               ; RAMWRT off
        inc $54
        bne AR3
        inc $55
AR3:    sec
        lda $56
        sbc #$00
        sta $56
        lda $57
        sbc #$02
        sta $57
        lda $56
        ora $57
        bne AUXRUN
        clc                     ; len == 0: clean success (carry clear)
ARDONE: rts

; Mode-driven switch table (sec 6.5). bit0 TEXT on ($C051), bit1 80COL on
; ($C00D), bit2 HIRES on ($C057), bit3 DHIRES on ($C05E). Everything else
; is cleared unconditionally before the table is applied.
MODETAB:
        ; Inverse of modes.ts deriveMode (the pinned ModeId derivation):
        ; each entry is the switch mask whose on-state derives back to that
        ; ModeId. bit0 TEXT, bit1 80COL, bit2 HIRES, bit3 DHIRES.
        !byte $01               ; mode 0: 40-col text     (TEXT)
        !byte $03               ; mode 1: 80-col text     (TEXT+80COL)
        !byte $00               ; mode 2: lo-res / no-switch catch-all
        !byte $0A               ; mode 3: DHGR 80COL      (80COL+DHIRES)
        !byte $04               ; mode 4: hi-res          (HIRES)
        !byte $0E               ; mode 5: 80-col DHGR     (80COL+HIRES+DHIRES)
        !byte $0E               ; mode 6: mode 5 + RGB gating (same layout)

; End of program — the self-relocation copy upper bound ($2000..PROG_END).
PROG_END: