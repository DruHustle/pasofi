import type { MouseEventHandler } from 'react';
import Icon from './Icon';
import { pasofiContact } from './support-contact';
import { OffsiteText, offsiteLabel, offsiteLink } from './offsite-link';

export default function WhatsAppLink({ label = 'Contact Agent', className = '', onClick }: {
  label?: 'Contact Agent' | 'Chat on WhatsApp'; className?: string; onClick?: MouseEventHandler<HTMLAnchorElement>;
}) {
  return <a className={`pasofi-whatsapp-link ${className}`} href={pasofiContact.whatsappUrl} {...offsiteLink} aria-label={offsiteLabel(label === 'Contact Agent' ? 'Contact Agent on WhatsApp' : label)} onClick={onClick}>
    <Icon name="whatsapp"/><OffsiteText>{label}</OffsiteText>
  </a>;
}
