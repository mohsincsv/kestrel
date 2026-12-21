export function dedupe(list) {
  return list.filter((item, index) => list.indexOf(item) === index);
}
