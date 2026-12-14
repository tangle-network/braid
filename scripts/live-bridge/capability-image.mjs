// A PNG with one word drawn in block capitals, for the attachments cell: the word exists nowhere but in the
// pixels, so a runner that names it has read the image. No dependency: a 5x7 bitmap font and Node's zlib.
import { deflateSync } from 'node:zlib'

const GLYPHS = Object.freeze({
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  C: ['.####', '#....', '#....', '#....', '#....', '#....', '.####'],
  E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  F: ['#####', '#....', '#....', '####.', '#....', '#....', '#....'],
  H: ['#...#', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#'],
  L: ['#....', '#....', '#....', '#....', '#....', '#....', '#####'],
  M: ['#...#', '##.##', '#.#.#', '#.#.#', '#...#', '#...#', '#...#'],
  N: ['#...#', '##..#', '#.#.#', '#..##', '#...#', '#...#', '#...#'],
  P: ['####.', '#...#', '#...#', '####.', '#....', '#....', '#....'],
  R: ['####.', '#...#', '#...#', '####.', '#.#..', '#..#.', '#...#'],
  T: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  U: ['#...#', '#...#', '#...#', '#...#', '#...#', '#...#', '.###.'],
  X: ['#...#', '#...#', '.#.#.', '..#..', '.#.#.', '#...#', '#...#'],
  Z: ['#####', '....#', '...#.', '..#..', '.#...', '#....', '#####'],
})
const LETTERS = Object.keys(GLYPHS)
const SCALE = 16
const MARGIN = 2

/** Five letters chosen by the cell's nonce: not a dictionary word, so it cannot be guessed. */
export function imageWord(nonce) {
  const bytes = Buffer.from(nonce, 'hex')
  return Array.from({ length: 5 }, (_, index) => {
    const value = (bytes[index % bytes.length] ?? index) + index * 7
    return LETTERS[value % LETTERS.length]
  }).join('')
}

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index
  for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  return value >>> 0
})

function crc32(buffer) {
  let value = 0xffffffff
  for (const byte of buffer) value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8)
  return (value ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, checksum])
}

/** The word in black block capitals on white, as PNG bytes. */
export function wordImage(word) {
  const cells = word.length * 5 + (word.length - 1) + MARGIN * 2
  const width = cells * SCALE
  const height = (7 + MARGIN * 2) * SCALE
  const rows = []
  for (let y = 0; y < height; y += 1) {
    const row = Buffer.alloc(1 + width * 3, 0xff)
    row[0] = 0
    const glyphRow = Math.floor(y / SCALE) - MARGIN
    if (glyphRow >= 0 && glyphRow < 7)
      for (let x = 0; x < width; x += 1) {
        const cell = Math.floor(x / SCALE) - MARGIN
        if (cell < 0 || cell % 6 === 5) continue
        const glyph = GLYPHS[word[Math.floor(cell / 6)]]
        if (glyph?.[glyphRow][cell % 6] === '#') row.fill(0, 1 + x * 3, 4 + x * 3)
      }
    rows.push(row)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header.set([8, 2, 0, 0, 0], 8)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(rows))),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
