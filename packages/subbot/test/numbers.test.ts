import { expect, it } from 'vitest';
import { digits } from '../src/numbers.js';

it.each([
  [
    'Between nineteen sixty eight and nineteen seventy two, nine missions.',
    'Between 1968 and 1972, nine missions.',
  ],
  [
    'In nineteen oh five, or two thousand and eight, or twenty twenty five',
    'In 1905, or 2008, or 2025',
  ],
  ['twenty five thousand miles, three hundred and sixty-five days', '25,000 miles, 365 days'],
  [
    'five point two million, zero point five, ninety percent, twenty million',
    '5.2 million, 0.5, 90%, 20 million',
  ],
  ['between sixteen and twenty, fifteen hundred men', 'between 16 and 20, 1500 men'],
])('writes %s in digits', (said, written) => {
  expect(digits(said)).toBe(written);
});

it.each([
  'Four, three, two, one. A hundred. Two million.',
  // Several numbers in a row, not one.
  'five five five twelve, eleven ten nine, seven eleven, ten thirty, sixteen seventeen years',
  // Parts of something longer.
  'the twenty first century, the ninety-ninth, one hundred and twentieth, one million twenty five thousand, a hundred and fifty',
  // The start of a sentence, or a name.
  'Twenty five thousand miles, Eleven.',
  'At that point five of us sang, in the sixties. Someone often tends to.',
])('leaves alone: %s', (said) => {
  expect(digits(said)).toBe(said);
});
