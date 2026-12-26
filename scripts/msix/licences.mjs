// Which licence expressions may ship. Anything else stops the build until a
// person has read its terms.
const ALLOWED = new Set([
  "0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "CC0-1.0", "ISC", "MIT", "MIT-0",
  "MPL-2.0", "Unicode-3.0", "Unlicense", "Zlib",
]);

/** An SPDX expression is shippable when one side of every OR and both sides of every AND are. */
export function allowed(expression) {
  // Crates written before SPDX separate alternatives with a slash.
  const tokens = (expression ?? "").replace(/\//g, " OR ").match(/\(|\)|[^\s()]+/g) ?? [];
  let at = 0;
  const one = () => {
    const token = tokens[at++];
    if (token !== "(") return ALLOWED.has(token);
    const inside = any();
    at++;
    return inside;
  };
  const all = () => {
    let result = one();
    while (tokens[at] === "AND") {
      at++;
      result = one() && result;
    }
    return result;
  };
  const any = () => {
    let result = all();
    while (tokens[at] === "OR") {
      at++;
      result = all() || result;
    }
    return result;
  };
  return tokens.length > 0 && any() && at === tokens.length;
}
