// The QR code beside a customer's five-minute cash code. It opens the staff page
// with the code in the link's fragment, which is never sent to a server. Scanning
// releases nothing: a signed-in agent still looks it up and confirms the cash.
export function cashCodeUrl(code: string) {
  return `https://pasofi.mobile.onesa.eu/admin#cash?code=${encodeURIComponent(code.toUpperCase().replace(/[-\s]/g, ''))}`;
}
