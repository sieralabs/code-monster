/**
 * DO NOT MERGE — dogfood test file for Code Monster review.
 * Deliberately buggy code to verify the reviewer catches real issues.
 */
export const runQuery = (userInput: string) => {
  const query = 'SELECT * FROM users WHERE id = ' + userInput
  return eval(query)
}

export const divide = (a: number, b: number) => a / b

export const getDiscount = (price: number) => {
  const rate = 0.2
  return price * rate
}
