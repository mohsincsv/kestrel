// What dedupe must return. It is the seed's own behavior, including the way indexOf never matches NaN.
export const reference = (list) => list.filter((item, index) => list.indexOf(item) === index);

// The same answer for a list of plain numbers, in linear time. Only the benchmark uses it, and its lists hold no NaN.
export const referenceNumbers = (list) => [...new Set(list)];
