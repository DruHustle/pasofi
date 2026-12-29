import Icon from './Icon';
import { useStaffHere } from './staff-here';
import './staff-here.css';

/** The entry at the end of every page. Staff who are signed in have the bar at the top. */
export function StaffFooterEntry({ open }: { open: (button: HTMLButtonElement) => void }) {
  if (useStaffHere()?.state === 'signed-in') return null;
  return <button type="button" onClick={event => open(event.currentTarget)}>Staff sign-in</button>;
}

/** The row in Help, as in the app. */
export function StaffHelpEntry({ open }: { open: (button: HTMLButtonElement) => void }) {
  return <button type="button" className="staff-help-entry" onClick={event => open(event.currentTarget)}><Icon name="user"/><span><strong>Staff sign-in</strong><small>For PasoFi agents and administrators</small></span><Icon name="arrow"/></button>;
}

/** The way to the staff page for someone this browser does not know as staff. For known staff, the bar above every page takes over. */
export default function StaffEntry({ open }: { open: (button: HTMLButtonElement) => void }) {
  if (useStaffHere()) return null;
  return <p className="staff-entry">Work for PasoFi? <button type="button" onClick={event => open(event.currentTarget)}>Staff sign-in</button></p>;
}
