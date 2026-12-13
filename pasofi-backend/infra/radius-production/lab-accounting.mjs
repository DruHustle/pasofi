// Only for the disposable transport fixture. Never echo packet contents or secrets.
export function checkAccounting(result, label, {denied = false, recorded} = {}) {
  const output = `${result.stdout}\n${result.stderr}`;
  const replies = (output.match(/^\s*Received Accounting-Response\b/gm) ?? []).length;
  const sent = /^\s*Sent Accounting-Request\b/m.test(output);
  const noReply = /\bNo (?:reply|response) from server\b/i.test(output);
  if (denied ? replies === 0 && sent && noReply && result.code === 1
             : sent && replies === 1 && !noReply && result.code === 0) return;
  const evidence = recorded === undefined ? '' : `, recorded=${recorded}`;
  throw Error(`${label} expected ${denied ? 'denial' : 'one acknowledgement'} (exit=${result.code}, sent=${sent}, noReply=${noReply}, replies=${replies}${evidence})`);
}
