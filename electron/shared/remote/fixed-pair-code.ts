export const FIXED_PAIR_CODE_MIN_LENGTH = 9
export const FIXED_PAIR_CODE_MAX_LENGTH = 15

export type FixedPairCodeValidationError = 'length' | 'charset'

/** 固定配对码强度校验：9-15 位可见 ASCII，必须同时包含大写字母、小写字母、数字和特殊符号 */
export function validateFixedPairCode(code: string): { ok: true } | { ok: false; error: FixedPairCodeValidationError } {
  const value = String(code || '')
  if (value.length < FIXED_PAIR_CODE_MIN_LENGTH || value.length > FIXED_PAIR_CODE_MAX_LENGTH) {
    return { ok: false, error: 'length' }
  }
  if (!/^[\x21-\x7E]+$/.test(value)) return { ok: false, error: 'charset' }
  if (!/[a-z]/.test(value) || !/[A-Z]/.test(value) || !/\d/.test(value) || !/[^A-Za-z0-9]/.test(value)) {
    return { ok: false, error: 'charset' }
  }
  return { ok: true }
}
