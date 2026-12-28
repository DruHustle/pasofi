import { useState } from 'react';
import { openStaffWorkspace, staffAvailable, useStaffHere } from './staff-here';

/** On every screen, only where PasoFi staff opened the staff page before: the way back to it, one tap away. */
export default function StaffHereBar() {
  const here = useStaffHere(), [failed, setFailed] = useState(false);
  if (!here || !staffAvailable()) return null;
  return <section className="staff-here" aria-label="PasoFi staff">
    {failed ? <p role="alert">The staff workspace could not be opened. Please try again.</p> : <p>PasoFi staff</p>}
    <button type="button" onClick={() => { setFailed(false); void openStaffWorkspace().catch(() => setFailed(true)); }}>Staff workspace</button>
  </section>;
}
