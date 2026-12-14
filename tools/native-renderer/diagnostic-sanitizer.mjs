export function sanitizeDiagnostic(value, secrets = []) {
  let message = String(value || '操作失败');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      message = message.split(secret).join('[redacted]');
    }
  }
  return message
    .replace(/data:[^,]+,[^"' )]+/gi, 'data:[redacted]')
    .replace(/blob:[^"' )]+/gi, 'blob:[redacted]')
    .slice(0, 2000);
}
