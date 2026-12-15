import * as MenuSelect from '@radix-ui/react-select';
import { Check, ChevronDown } from 'lucide-react';

export function Select<V extends string | number>({ value, options, onChange, label, onCloseAutoFocus }: {
  value: V; options: { value: V; label: string; detail?: string }[]; onChange: (v: V) => void; label?: string;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  return <MenuSelect.Root value={String(value)} onValueChange={key => {
    const option = options.find(o => String(o.value) === key);
    if (option) onChange(option.value);
  }}>
    <MenuSelect.Trigger className="cselect-trigger" aria-label={label} title={options.find(o => o.value === value)?.detail}><MenuSelect.Value /><MenuSelect.Icon asChild><ChevronDown size={13} /></MenuSelect.Icon></MenuSelect.Trigger>
    <MenuSelect.Portal><MenuSelect.Content onCloseAutoFocus={onCloseAutoFocus} position="popper" sideOffset={5} collisionPadding={8} className="cselect-popover">
      <MenuSelect.Viewport>{options.map(o => <MenuSelect.Item className="cselect-option" textValue={o.label} key={o.value} value={String(o.value)}>
        <span className="option-text">
          <MenuSelect.ItemText>{o.label}</MenuSelect.ItemText>
          {o.detail && <small>{o.detail}</small>}
        </span><MenuSelect.ItemIndicator><Check size={13} /></MenuSelect.ItemIndicator>
      </MenuSelect.Item>)}</MenuSelect.Viewport>
    </MenuSelect.Content></MenuSelect.Portal>
  </MenuSelect.Root>;
}
