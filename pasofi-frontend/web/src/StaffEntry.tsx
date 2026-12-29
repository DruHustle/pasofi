import { useStaffHere } from './staff-here';
import './staff-here.css';

/** The entry at the end of every page. Staff who are signed in have the bar at the top. */
export function StaffFooterEntry({ open }: { open: (button: HTMLButtonElement) => void }) {
  if (useStaffHere()?.state === 'signed-in') return null;
  return <button type="button" onClick={event => open(event.currentTarget)}>Staff sign-in</button>;
}

/** The way to the staff page for someone this browser does not know as staff. For known staff, the bar above every page takes over. `late` waits a moment, so that it does not flash up while Account loads. */
export default function StaffEntry({ open, late = false }: { open: (button: HTMLButtonElement) => void; late?: boolean }) {
  if (useStaffHere()) return null;
  return <p className={late ? 'staff-entry staff-entry-late' : 'staff-entry'}>Work for PasoFi? <button type="button" onClick={event => open(event.currentTarget)}>Staff sign-in</button></p>;
}
