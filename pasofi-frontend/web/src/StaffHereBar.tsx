import { useEffect } from 'react';
import { checkStaffHere, forgetStaff, roleNames, useStaffHere } from './staff-here';
import './staff-here.css';

/** For signed-in staff only, on every page outside the staff workspace: who is signed in, and the way back. */
export default function StaffHereBar({ open }: { open: (button: HTMLButtonElement) => void }) {
  const staff = useStaffHere();
  useEffect(() => { void checkStaffHere(); }, [staff]);
  if (!staff) return null;
  return <section className="staff-here" aria-label="PasoFi staff" data-sentry-block="">
    <p>{staff.state === 'signed-in' ? <>Signed in as <strong>{staff.name}</strong>{staff.role && ` · ${roleNames[staff.role]}`}</>
      : staff.state === 'ended' ? <>Your staff sign-in has ended. <button type="button" className="staff-here-hide" onClick={forgetStaff}>Not staff? Hide this</button></> : 'PasoFi staff'}</p>
    <button type="button" className="secondary" onClick={event => open(event.currentTarget)}>{staff.state === 'ended' ? 'Sign in again' : 'Staff workspace'}</button>
  </section>;
}
