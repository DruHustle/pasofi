import { useState } from 'react';
import { openStaffWorkspace, staffAvailable, useStaffHere } from './staff-here';

/** The way to the staff page on a phone that has not opened it before. Where it has, the bar above every screen takes over. */
export default function StaffEntry({ opened }: { opened?: () => void }) {
  const here = useStaffHere(), [failed, setFailed] = useState(false);
  if (!staffAvailable() || here) return null;
  return <div className="staff-entry"><p>Work for PasoFi? <button type="button" onClick={() => { setFailed(false); void openStaffWorkspace().then(opened, () => setFailed(true)); }}>Staff sign-in</button></p>
    {failed && <p role="alert">Staff sign-in could not be opened. Please try again.</p>}</div>;
}
