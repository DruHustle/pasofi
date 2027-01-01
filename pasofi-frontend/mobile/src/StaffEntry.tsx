import { useState } from 'react';
import Icon from './Icon';
import { openStaffWorkspace, staffAvailable, useStaffHere } from './staff-here';

/** Opens the staff page, and says so when the phone could not. */
function useStaffPage(opened?: () => void) {
  const [failed, setFailed] = useState(false);
  return {
    open: () => { setFailed(false); void openStaffWorkspace().then(opened, () => setFailed(true)); },
    problem: failed && <p role="alert">Staff sign-in could not be opened. Please try again.</p>,
  };
}

/** The row in Help. */
export function StaffHelpEntry() {
  const { open, problem } = useStaffPage();
  return <><button type="button" className="mobile-help-link" onClick={open}>
    <span className="mobile-help-icon"><Icon name="voucher" /></span>
    <span><strong>Staff sign-in</strong><small>For PasoFi agents and administrators</small></span>
    <Icon name="arrow" />
  </button>{problem}</>;
}

/** The way to the staff page on a phone that has not opened it before. Where it has, the bar above every screen takes over. */
export default function StaffEntry({ opened }: { opened?: () => void }) {
  const here = useStaffHere(), { open, problem } = useStaffPage(opened);
  if (!staffAvailable() || here) return null;
  return <div className="staff-entry"><p>Work for PasoFi? <button type="button" onClick={open}>Staff sign-in</button></p>
    {problem}</div>;
}
