import {useEffect, useId, useRef, useState, type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import {t} from '../../lib/i18n';

/**
 * One setting: what it is on the left, the control on the right.
 *
 * `stack` puts the control underneath instead, for the ones that need the
 * whole width (track builder, textareas, the sound grid).
 */
/**
 * A note's tone is what makes it readable at a glance: `plain` reads as help
 * text, so a note that is only restating what the setting does does not shout
 * for attention the way an actual warning has to.
 */
export interface RowNote {
  text: string;
  tone?: 'plain' | 'accent' | 'warning';
}

export function Row({
  label,
  help,
  note,
  stack,
  children,
}: {
  label: string;
  help?: ReactNode;
  note?: RowNote | null;
  stack?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="srow" data-stack={stack || undefined}>
      <div className="srow-label">
        <strong>{label}</strong>
        {help ? <span>{help}</span> : null}
        {note?.text ? (
          <span className="srow-note" data-tone={note.tone ?? 'plain'}>
            {note.text}
          </span>
        ) : null}
      </div>
      <div className="srow-control">{children}</div>
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}>
      <span className="switch-thumb" />
    </button>
  );
}

export function Select({
  value,
  onChange,
  options,
  disabled,
  label,
}: {
  value: string;
  onChange: (next: string) => void;
  /** Flat options, or groups of them. */
  options: Array<[string, string]> | Array<{group: string; options: Array<[string, string]>}>;
  disabled?: boolean;
  label: string;
}) {
  const grouped = options.length > 0 && !Array.isArray(options[0]);
  const groups = grouped
    ? options as Array<{group: string; options: Array<[string, string]>}>
    : [{group: '', options: options as Array<[string, string]>}];
  const flat = groups.flatMap(group => group.options);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [position, setPosition] = useState({left: 0, top: 0, bottom: 0, above: false, width: 0, maxHeight: 240});
  const search = useRef({text: '', time: 0});
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const id = useId();
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => {
      if (!trigger.current?.contains(event.target as Node) && !menu.current?.contains(event.target as Node)) setOpen(false);
    };
    const dismiss = (event: Event) => { if (!menu.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    window.addEventListener('resize', dismiss);
    document.addEventListener('scroll', dismiss, true);
    return () => {
      document.removeEventListener('mousedown', close);
      window.removeEventListener('resize', dismiss);
      document.removeEventListener('scroll', dismiss, true);
    };
  }, [open]);
  useEffect(() => {
    if (!open || !menu.current) return;
    const option = document.getElementById(`${id}-${active}`);
    if (!option) return;
    const item = option.getBoundingClientRect(), list = menu.current.getBoundingClientRect();
    if (item.top < list.top) menu.current.scrollTop -= list.top - item.top;
    else if (item.bottom > list.bottom) menu.current.scrollTop += item.bottom - list.bottom;
  }, [open, active, id]);
  const show = () => {
    const rect = trigger.current?.getBoundingClientRect();
    if (!rect) return;
    const below = window.innerHeight - rect.bottom - 8;
    const height = Math.min(280, Math.max(below, rect.top - 8));
    setPosition({left: rect.left, top: rect.bottom + 4, bottom: window.innerHeight - rect.top + 4, above: below < 180 && rect.top > below, width: rect.width, maxHeight: below >= 180 || rect.top <= below ? Math.max(40, Math.min(280, below - 4)) : height});
    setActive(Math.max(0, flat.findIndex(([v]) => v === value)));
    setOpen(true);
  };
  const choose = (index: number) => {
    if (flat[index]) onChange(flat[index][0]);
    setOpen(false);
    trigger.current?.focus();
  };
  let offset = 0;
  return (
    <div className="select-wrap">
      <button ref={trigger} type="button" role="combobox" className="select select-trigger" aria-label={label}
        aria-haspopup="listbox" aria-expanded={open} aria-controls={open ? id : undefined}
        aria-activedescendant={open ? `${id}-${active}` : undefined} disabled={disabled}
        onClick={() => open ? setOpen(false) : show()}
        onKeyDown={e => {
          if (e.key === 'Tab' && open) setOpen(false);
          if (e.key === 'Escape' && open) { e.preventDefault(); e.stopPropagation(); setOpen(false); }
          else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (!open) show();
            else setActive(i => Math.max(0, Math.min(flat.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1))));
          } else if (open && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); choose(active); }
          else if (open && e.key === 'Home') { e.preventDefault(); setActive(0); }
          else if (open && e.key === 'End') { e.preventDefault(); setActive(flat.length - 1); }
          else if (e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.preventDefault();
            const now = Date.now();
            search.current.text = (now - search.current.time < 700 ? search.current.text : '') + e.key.toLocaleLowerCase();
            search.current.time = now;
            const index = flat.findIndex(([, text]) => text.toLocaleLowerCase().startsWith(search.current.text));
            if (index >= 0) { if (!open) show(); setActive(index); }
          }
        }}>
        <span>{flat.find(([v]) => v === value)?.[1] ?? value}</span><Chevron />
      </button>
      {open ? createPortal(<div ref={menu} id={id} role="listbox" aria-label={label} className="select-menu"
        style={{left: position.left, top: position.above ? undefined : position.top, bottom: position.above ? position.bottom : undefined, width: position.width, maxHeight: position.maxHeight}}
        onScroll={e => e.stopPropagation()}>
        {groups.map((group, groupIndex) => {
          const start = offset; offset += group.options.length;
          return <div key={groupIndex} role={group.group ? 'group' : 'presentation'} aria-label={group.group || undefined}>
            {group.group ? <div className="select-group">{group.group}</div> : null}
            {group.options.map(([v, text], i) => <div key={`${v}-${i}`} id={`${id}-${start + i}`} role="option"
              aria-selected={v === value} className="select-option" data-active={active === start + i || undefined}
              onMouseMove={() => setActive(start + i)} onClick={() => choose(start + i)}>{text}</div>)}
          </div>;
        })}
      </div>, trigger.current?.closest('.scrim, .vice-app') ?? document.body) : null}
    </div>
  );
}

export function Slider({
  value,
  min,
  max,
  step,
  onChange,
  format,
  label,
  exact,
}: {
  value: number;
  min: number;
  max: number;
  step: number;
  onChange: (next: number) => void;
  format: (value: number) => string;
  label: string;
  /** Lets the readout be clicked to type a value in whole units, for ranges
   * too long to land on an exact number by dragging: clip length steps 5 s
   * across half an hour, so 60 s sat between two pixels (#240). */
  exact?: boolean;
}) {
  const [typing, setTyping] = useState<string | null>(null);
  // The filled portion is painted from a custom property so the track can be
  // one element rather than a stack of them.
  const filled = ((value - min) / (max - min)) * 100;
  const commit = () => {
    const next = Math.round(Number(typing));
    if (typing !== null && typing.trim() !== '' && Number.isFinite(next)) {
      onChange(Math.min(max, Math.max(min, next)));
    }
    setTyping(null);
  };
  return (
    <div className="slider">
      <input
        type="range"
        value={value}
        min={min}
        max={max}
        step={step}
        aria-label={label}
        style={{['--filled' as string]: `${Math.min(100, Math.max(0, filled))}%`}}
        onChange={e => onChange(Number(e.target.value))}
      />
      {!exact ? (
        <span className="slider-value mono">{format(value)}</span>
      ) : typing === null ? (
        <button
          type="button"
          className="slider-value slider-value-button mono"
          aria-label={t('settings.typeExact', {label})}
          title={t('settings.typeExact', {label})}
          onClick={() => setTyping(String(value))}>
          {format(value)}
        </button>
      ) : (
        <input
          type="number"
          className="slider-value slider-exact mono"
          aria-label={t('settings.typeExact', {label})}
          value={typing}
          min={min}
          max={max}
          step={1}
          autoFocus
          onFocus={e => e.currentTarget.select()}
          onChange={e => setTyping(e.target.value)}
          onBlur={commit}
          onKeyDown={e => {
            if (e.key === 'Enter') commit();
            if (e.key === 'Escape') {
              e.stopPropagation();
              setTyping(null);
            }
          }}
        />
      )}
    </div>
  );
}

export function TextField({
  value,
  onChange,
  placeholder,
  label,
  mono,
  wide,
  type = 'text',
  min,
  max,
}: {
  value: string | number;
  onChange: (next: string) => void;
  placeholder?: string;
  label: string;
  mono?: boolean;
  wide?: boolean;
  type?: 'text' | 'number';
  min?: number;
  max?: number;
}) {
  return (
    <input
      className="text-input"
      data-mono={mono || undefined}
      data-wide={wide || undefined}
      type={type}
      min={min}
      max={max}
      value={value}
      placeholder={placeholder}
      aria-label={label}
      spellCheck={false}
      onChange={e => onChange(e.target.value)}
    />
  );
}

export function TextArea({
  value,
  onChange,
  placeholder,
  label,
  rows = 3,
}: {
  value: string;
  onChange: (next: string) => void;
  placeholder?: string;
  label: string;
  rows?: number;
}) {
  return (
    <textarea
      className="text-area mono"
      rows={rows}
      value={value}
      placeholder={placeholder}
      aria-label={label}
      spellCheck={false}
      onChange={e => onChange(e.target.value)}
    />
  );
}

/** The five custom notification sounds, as a labelled grid. */
export function SoundGrid({
  fields,
  values,
  onChange,
}: {
  fields: ReadonlyArray<readonly [string, string, string]>;
  values: Record<string, string>;
  onChange: (key: string, next: string) => void;
}) {
  const id = useId();
  return (
    <div className="sound-grid">
      {fields.map(([key, labelKey, placeholder]) => (
        <label key={key} htmlFor={`${id}-${key}`}>
          <span>{t(labelKey)}</span>
          <input
            id={`${id}-${key}`}
            className="text-input"
            data-mono
            value={values[key] ?? ''}
            placeholder={placeholder}
            spellCheck={false}
            onChange={e => onChange(key, e.target.value)}
          />
        </label>
      ))}
    </div>
  );
}

const Chevron = () => (
  <svg
    className="select-chevron"
    width={14}
    height={14}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={2.2}
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true">
    <path d="m6 9 6 6 6-6" />
  </svg>
);
