import { deepEqual, equal } from 'node:assert/strict'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

import { temporaryFile } from 'tempy'

import { TextFile, TextFileSync } from './TextFile.js'

await test('TextFile', async () => {
  const str = 'foo'
  const file = new TextFile(temporaryFile())

  // Null if file doesn't exist
  equal(await file.read(), null)

  // Write
  equal(await file.write(str), undefined)

  // Read
  deepEqual(await file.read(), str)
})

await test('TextFileSync', () => {
  const str = 'foo'
  const file = new TextFileSync(temporaryFile())

  // Null if file doesn't exist
  equal(file.read(), null)

  // Write
  equal(file.write(str), undefined)

  // Read
  deepEqual(file.read(), str)
})

await test('RaceCondition', async () => {
  const file = new TextFile(temporaryFile())
  const promises: Promise<void>[] = []

  let i = 0
  for (; i <= 100; i++) {
    promises.push(file.write(String(i)))
  }

  await Promise.all(promises)

  equal(await file.read(), String(i - 1))
})

for (const name of ['data.txt', 'data with spaces.txt', 'données #1%.txt']) {
  await test(`TextFileSync file URL: ${name}`, () => {
    const filename = pathToFileURL(temporaryFile({ name }))
    const file = new TextFileSync(filename)

    equal(file.read(), null)
    file.write('first')
    equal(file.read(), 'first')
    file.write('second')
    equal(file.read(), 'second')
  })
}
