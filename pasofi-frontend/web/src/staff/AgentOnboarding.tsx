import { useState } from 'react';

export default function AgentOnboarding({ demo }: { demo: boolean }) {
  const [message, setMessage] = useState('');
  const applicationUrl = new URL(demo ? '/#staff?apply=1' : '/admin', window.location.origin).href;
  async function copyLink() {
    try { await navigator.clipboard.writeText(applicationUrl); setMessage('Link copied.'); }
    catch { setMessage('Select the link and copy it.'); }
  }
  return <section className="workspace-card" aria-labelledby="agent-onboarding-heading">
    <h3 id="agent-onboarding-heading">Onboard your agents</h3>
    {!demo && <p><a href="https://account.onesa.eu/admin?product=pasofi">Review staff and administrator requests</a></p>}
    <label className="form-grid">Agent application link<input readOnly type="url" value={applicationUrl} onFocus={event => event.currentTarget.select()} /></label>
    <button className="secondary" onClick={copyLink}>Copy agent application link</button>
    {message && <p role="status">{message}</p>}
  </section>;
}
