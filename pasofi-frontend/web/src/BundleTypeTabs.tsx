import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import './bundle-type-tabs.css';

const types = [
  { id: 'fixed', label: 'Fixed Bundles' },
  { id: 'unlimited', label: 'Unlimited Bundles' },
] as const;

/** One catalogue, with separate content and purchase rules for each bundle type. */
export default function BundleTypeTabs({ fixed, unlimited }: { fixed: ReactNode; unlimited: ReactNode }) {
  const id = useId(), controls = useRef<(HTMLButtonElement | null)[]>([]);
  const [selected, setSelected] = useState(0);
  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? types.length - 1
      : event.key === 'ArrowRight' ? (index + 1) % types.length
      : event.key === 'ArrowLeft' ? (index + types.length - 1) % types.length : null;
    if (next === null) return;
    event.preventDefault();
    setSelected(next);
    controls.current[next]?.focus();
  }
  return <>
    <div className="pf-bundle-tabs" role="tablist" aria-label="Bundle type">
      {types.map((type, index) => <button key={type.id} type="button" role="tab"
        id={`${id}-${type.id}-tab`} aria-controls={`${id}-${type.id}-panel`}
        aria-selected={selected === index} tabIndex={selected === index ? 0 : -1}
        ref={element => { controls.current[index] = element; }}
        onClick={() => setSelected(index)} onKeyDown={event => navigate(event, index)}>{type.label}</button>)}
    </div>
    {types.map((type, index) => <div key={type.id} className="pf-bundle-panel" role="tabpanel"
      id={`${id}-${type.id}-panel`} aria-labelledby={`${id}-${type.id}-tab`}
      hidden={selected !== index} tabIndex={0}>
      {selected === index && (index === 0 ? fixed : unlimited)}
    </div>)}
  </>;
}
