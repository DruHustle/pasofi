import React from 'react';
import { createRoot } from 'react-dom/client';
import { Capacitor, SystemBars, SystemBarsStyle, SystemBarType } from '@capacitor/core';
import { InvoiceLink } from './InvoiceActions';
import MobileApp from './MobileApp';
import { rescueLostTaps } from './lost-taps';

// The header is always navy and the bottom navigation always white, whatever the
// phone's own theme. Without this, a light-mode phone draws a black clock and
// battery on navy. iOS has only the status bar and ignores the bar's name.
// An Android System WebView older than version 140 cannot draw behind the phone's
// buttons: there they sit on a navy strip (styles.xml) and have to be white.
if (Capacitor.isNativePlatform()) {
  void SystemBars.setStyle({ style: SystemBarsStyle.Dark, bar: SystemBarType.StatusBar }).catch(() => {});
  const drawsBehindButtons = Number(/\bChrome\/(\d+)/.exec(navigator.userAgent)?.[1]) >= 140;
  if (Capacitor.getPlatform() === 'android') void SystemBars.setStyle({ style: drawsBehindButtons ? SystemBarsStyle.Light : SystemBarsStyle.Dark, bar: SystemBarType.NavigationBar }).catch(() => {});
}
if (Capacitor.getPlatform() === 'ios') rescueLostTaps();

createRoot(document.getElementById('root')!).render(<React.StrictMode><InvoiceLink/><MobileApp/></React.StrictMode>);
