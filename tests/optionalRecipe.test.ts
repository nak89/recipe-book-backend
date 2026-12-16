import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRecipeSchema, updateRecipeSchema } from '../validation.js'

const minimal = {
  title: 'Rice', photoUrl: 'https://images.unsplash.com/rice',
  ingredients: [{ name: 'Rice', quantity: 1, unit: 'cup' }],
  steps: [{ stepNumber: 1, instruction: 'ដាំបាយឱ្យឆ្អិន។' }],
}
test('only title and photo are required in recipe basics', () => {
  assert.deepEqual(createRecipeSchema.parse(minimal).tools, [])
  for (const schema of [createRecipeSchema, updateRecipeSchema]) {
    assert.ok(schema.safeParse(minimal).success)
    const cleared = { ...minimal, difficulty: null, totalMinutes: null, servings: null, description: null, cuisine: null, mealtime: null }
    assert.ok(schema.safeParse(cleared).success)
    for (const invalid of [{ title: ' ' }, { photoUrl: '' }, { ingredients: [] }, { steps: [] },
      { totalMinutes: 0 }, { servings: 0 }, { servings: 1.2 }, { difficulty: 'Unknown' }]) {
      assert.equal(schema.safeParse({ ...minimal, ...invalid }).success, false)
    }
  }
})
