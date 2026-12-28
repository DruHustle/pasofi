import { createContext } from 'react';
import type { Capabilities } from '../business';

/** What the service can do, for staff pages that are opened without being told. Null until it has answered. */
export const StaffCapabilities = createContext<Capabilities | null>(null);
