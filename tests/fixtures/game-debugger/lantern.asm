; Lantern: a small original Game Boy game. No library, no engine.
; The player carries a lantern left and right above a brick floor.

DEF rP1    EQU $FF00
DEF rIF    EQU $FF0F
DEF rLCDC  EQU $FF40
DEF rSTAT  EQU $FF41
DEF rLY    EQU $FF44
DEF rBGP   EQU $FF47
DEF rOBP0  EQU $FF48
DEF rIE    EQU $FFFF

SECTION "vblank", ROM0[$40]
  push af
  ld a, 1
  ld [wVblank], a
  pop af
  reti

SECTION "header", ROM0[$100]
  nop
  jp start
  ds $150 - @, 0

SECTION "main", ROM0[$150]
start:
  di
  ld sp, $FFFE
  call lcd_off
  call clear_vars
  call load_tiles
  call clear_map
  call clear_oam
  ld a, %11100100       ; background palette: white, light, dark, black
  ldh [rBGP], a
  xor a                 ; sprite palette
  ldh [rOBP0], a
  ld a, 72
  ld [wPlayerX], a
  ld a, 112
  ld [wPlayerY], a
  call draw_player
  ld a, %10010011       ; display on, tiles at $8000, sprites on, background on
  ldh [rLCDC], a
  ld a, 1
  ldh [rIE], a
  xor a
  ldh [rIF], a
  ei

main_loop:
  call read_pad
  call move_player
  call draw_player
  call draw_floor       ; keep the floor on screen
  ld hl, wTicks
  inc [hl]
  jr nz, wait_vblank
  inc hl
  inc [hl]
wait_vblank:
  halt
  ld a, [wVblank]
  and a
  jr z, wait_vblank
  xor a
  ld [wVblank], a
  jp main_loop

lcd_off:
  ldh a, [rLY]
  cp 144
  jr c, lcd_off
  xor a
  ldh [rLCDC], a
  ret

clear_vars:
  xor a
  ld [wVblank], a
  ld [wPad], a
  ld [wTicks], a
  ld [wTicks + 1], a
  ret

load_tiles:
  ld hl, $8000
  ld de, tiles
  ld b, tiles_end - tiles
.copy
  ld a, [de]
  ld [hl+], a
  inc de
  dec b
  jr nz, .copy
  ret

clear_map:
  ld hl, $9800
.cell
  xor a
  ld [hl+], a
  ld a, h
  cp $9C
  jr nz, .cell
  ret

clear_oam:
  ld hl, $FE00
  ld b, 160
  xor a
.cell
  ld [hl+], a
  dec b
  jr nz, .cell
  ret

; Reads the direction pad into wPad: bit 0 right, bit 1 left, bit 2 up, bit 3 down.
read_pad:
  ld a, %00100000
  ldh [rP1], a
  ldh a, [rP1]
  ldh a, [rP1]
  cpl
  and $0F
  ld [wPad], a
  ld a, %00110000
  ldh [rP1], a
  ret

move_player:
  ld a, [wPad]
  ld b, a
  ld a, [wPlayerX]
  bit 0, b
  jr z, .noRight
  cp 152
  jr nc, .noRight
  inc a
.noRight
  bit 1, b
  jr z, .noLeft
  and a
  jr z, .noLeft
  dec a
.noLeft
  ld [wPlayerX], a
  ret

; Sprite 0 is the lantern. The hardware offsets sprites by 16 lines and 8 columns.
draw_player:
  ld hl, $FE00
  ld a, [wPlayerY]
  add 16
  ld [hl+], a
  ld a, [wPlayerX]
  add 8
  ld [hl+], a
  ld a, 2
  ld [hl+], a
  xor a
  ld [hl], a
  ret

; Writes A to video RAM at HL once the display controller lets the CPU in.
vram_put:
  push af
.wait
  ldh a, [rSTAT]
  and %00000010
  jr nz, .wait
  pop af
  ld [hl], a
  ret

; Draws the sky (tile 0) and two rows of bricks (tile 1) into the background map.
draw_floor:
  ld hl, $9800
.cell
  ld a, h
  cp $9A
  ld a, 0
  jr c, .put
  ld a, 1
.put
  call vram_put
  inc hl
  ld a, h
  cp $9C
  jr nz, .cell
  ret

tiles:
  ; tile 0: sky
  ds 16, 0
  ; tile 1: bricks
  dw `33333333
  dw `31113111
  dw `31113111
  dw `33333333
  dw `11311131
  dw `11311131
  dw `33333333
  dw `31113111
  ; tile 2: lantern
  dw `00333300
  dw `03222230
  dw `32112223
  dw `32122223
  dw `32222223
  dw `32222223
  dw `03222230
  dw `00333300
tiles_end:

SECTION "vars", WRAM0
wVblank:  ds 1
wPad:     ds 1
wPlayerX: ds 1
wPlayerY: ds 1
wTicks:   ds 2
