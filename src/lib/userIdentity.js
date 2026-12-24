const NAME_IDENTIFIER_CLAIM = 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier';

function normalizeUserId(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }

  if (typeof value !== 'string') {
    return null;
  }

  const text = value.trim();
  if (!/^\d+$/.test(text)) {
    return null;
  }

  const parsed = Number(text);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function sameUserId(left, right) {
  const leftId = normalizeUserId(left);
  const rightId = normalizeUserId(right);
  return leftId !== null && leftId === rightId;
}

module.exports = {
  NAME_IDENTIFIER_CLAIM,
  normalizeUserId,
  sameUserId,
};
