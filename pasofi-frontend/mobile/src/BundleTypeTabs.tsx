import { useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import './bundle-type-tabs.css';

const types = [
  { id: 'fixed', label: 'Fixed Bundles' },
  { id: 'unlimited', label: 'Unlimited Bundles' },
] as const;
export type BundleType = typeof types[number]['id'];

/** One catalogue, with separate content and purchase rules for each bundle type. */
export default function BundleTypeTabs({ fixed, unlimited, selected, onSelect, controls }: {
  fixed: ReactNode; unlimited: ReactNode; selected: BundleType;
  onSelect: (type: BundleType) => void; controls?: ReactNode;
}) {
  const id = useId(), tabs = useRef<(HTMLButtonElement | null)[]>([]);
  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? types.length - 1
      : event.key === 'ArrowRight' ? (index + 1) % types.length
      : event.key === 'ArrowLeft' ? (index + types.length - 1) % types.length : null;
    if (next === null) return;
    event.preventDefault();
    onSelect(types[next].id);
    tabs.current[next]?.focus();
  }
  return <>
    <div className="pf-bundle-tabs" role="tablist" aria-label="Bundle type">
      {types.map((type, index) => <button key={type.id} type="button" role="tab"
        id={`${id}-${type.id}-tab`} aria-controls={`${id}-${type.id}-panel`}
        aria-selected={selected === type.id} tabIndex={selected === type.id ? 0 : -1}
        ref={element => { tabs.current[index] = element; }}
        onClick={() => onSelect(type.id)} onKeyDown={event => navigate(event, index)}>{type.label}</button>)}
    </div>
    {controls}
    {types.map((type, index) => <div key={type.id} className="pf-bundle-panel" role="tabpanel"
      id={`${id}-${type.id}-panel`} aria-labelledby={`${id}-${type.id}-tab`}
      hidden={selected !== type.id} tabIndex={0}>
      {selected === type.id && (index === 0 ? fixed : unlimited)}
    </div>)}
  </>;
}
