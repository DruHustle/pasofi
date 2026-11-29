import type { MouseEventHandler } from 'react';
import Icon from './Icon';
import { pasofiContact } from './support-contact';

export default function WhatsAppLink({ label = 'Agent', className = '', onClick }: {
  label?: 'Agent' | 'Chat on WhatsApp'; className?: string; onClick?: MouseEventHandler<HTMLAnchorElement>;
}) {
  return <a className={`pasofi-whatsapp-link ${className}`} href={pasofiContact.whatsappUrl} target="_blank" rel="noopener noreferrer" aria-label={`${label === 'Agent' ? 'Agent on WhatsApp' : label} ${pasofiContact.phoneDisplay}`} onClick={onClick}>
    <Icon name="whatsapp"/><span>{label}<br/>{pasofiContact.phoneDisplay}</span>
  </a>;
}
