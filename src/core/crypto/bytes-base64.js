// 32 КиБ — ниже предела аргументов, на котором
// String.fromCharCode.apply(null, bytes) падает с RangeError.
const CHUNK_SIZE = 0x8000;

export function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK_SIZE));
  }
  return btoa(binary);
}
