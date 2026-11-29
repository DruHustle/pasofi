import type { MouseEventHandler } from 'react';
import Icon from './Icon';
import { pasofiContact } from './support-contact';

export default function WhatsAppLink({ label = 'Contact Agent', className = '', onClick }: {
  label?: 'Contact Agent' | 'Chat on WhatsApp'; className?: string; onClick?: MouseEventHandler<HTMLAnchorElement>;
}) {
  return <a className={`pasofi-whatsapp-link ${className}`} href={pasofiContact.whatsappUrl} target="_blank" rel="noopener noreferrer" aria-label={label === 'Contact Agent' ? 'Contact Agent on WhatsApp' : label} onClick={onClick}>
    <Icon name="whatsapp"/><span>{label}</span>
  </a>;
}
