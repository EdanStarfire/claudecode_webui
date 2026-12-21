// Count labels of the Portfolio (issue #2452): "1 session", "0 sessions", "2 of 1 ..." never reads "1 sessions".
export const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
/** "N of M sessions": the noun agrees with the total M ("0 of 1 session"). */
export const pluralOf = (n, total, word) => `${n} of ${plural(total, word)}`
