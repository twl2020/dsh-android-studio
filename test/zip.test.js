import { test } from 'node:test'
import assert from 'node:assert/strict'
import { crc32, zip } from '../lib/zip.js'

test('zip: CRC-32 matches the reference check value', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926)
  assert.equal(crc32(Buffer.alloc(0)), 0)
})

test('zip: stored archive keeps its headers, directory and end record consistent', () => {
  const files = [
    { name: 'a.txt', data: Buffer.from('hi') },
    { name: 'shots/b.png', data: Buffer.from([1, 2, 3, 4]) },
  ]
  const archive = zip(files, new Date(2026, 0, 2, 3, 4, 6))

  // Local header for the first entry, immediately followed by its name and data.
  assert.equal(archive.readUInt32LE(0), 0x04034b50)
  assert.equal(archive.readUInt16LE(8), 0) // stored, not deflated
  assert.equal(archive.readUInt32LE(14), crc32(Buffer.from('hi')))
  assert.equal(archive.readUInt16LE(26), 5)
  assert.equal(archive.subarray(30, 35).toString(), 'a.txt')
  assert.equal(archive.subarray(35, 37).toString(), 'hi')

  const end = archive.length - 22
  assert.equal(archive.readUInt32LE(end), 0x06054b50)
  assert.equal(archive.readUInt16LE(end + 8), 2) // entries on this disk
  assert.equal(archive.readUInt16LE(end + 10), 2) // total entries
  const directory = archive.readUInt32LE(end + 16)
  assert.equal(archive.readUInt32LE(directory), 0x02014b50)
  assert.equal(archive.readUInt32LE(end + 12), archive.length - 22 - directory)
  // The second entry's central record points at its own local header.
  const second = directory + 46 + 5
  assert.equal(archive.subarray(second + 46, second + 46 + 11).toString(), 'shots/b.png')
  assert.equal(archive.readUInt32LE(second + 42), 30 + 5 + 2)
})
