import { prepareSessionStorage } from './session-namespace';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { InvoiceLink } from './InvoiceActions';
import MobileApp from './MobileApp';

if (prepareSessionStorage()) {
  createRoot(document.getElementById('root')!).render(<React.StrictMode><InvoiceLink/><MobileApp/></React.StrictMode>);
} else {
  document.getElementById('root')!.textContent = 'Your pending checkout is still saved in this tab. Free browser storage, then reload to continue.';
}
