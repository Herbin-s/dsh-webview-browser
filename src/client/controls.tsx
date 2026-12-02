import { Button } from '@ui-sdk/react/button'
import { Checkbox, CheckboxIndicator } from '@ui-sdk/react/checkbox'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from '@ui-sdk/react/collapsible'
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from '@ui-sdk/react/popover'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectTrigger,
  SelectValue,
} from '@ui-sdk/react/select'
import {
  Timeline,
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  TimelineTime,
  TimelineTitle,
} from '@ui-sdk/react/timeline'
import { Toolbar, ToolbarButton, ToolbarSeparator } from '@ui-sdk/react/toolbar'
import { Tooltip, TooltipContent, TooltipTrigger } from '@ui-sdk/react/tooltip'
import type { ReactNode } from 'react'
import { CheckIcon, ChevronIcon } from './icons.js'

export {
  Button,
  Checkbox,
  CheckboxIndicator,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
  Timeline,
  TimelineConnector,
  TimelineDescription,
  TimelineItem,
  TimelineMarker,
  TimelineTime,
  TimelineTitle,
  Toolbar,
  ToolbarButton,
  ToolbarSeparator,
}

export function ToolbarIconAction(props: {
  readonly label: string
  readonly disabled?: boolean
  readonly pending?: boolean
  readonly onClick: () => unknown
  readonly children: ReactNode
}) {
  const { label, disabled, pending, onClick, children } = props
  return (
    <Tooltip delay={350} type="label">
      <TooltipTrigger
        render={
          <ToolbarButton
            className="dsh-wv-icon-btn"
            aria-label={label}
            disabled={disabled}
            data-pending={pending ? '' : undefined}
            onClick={() => {
              void onClick()
            }}
          >
            {children}
          </ToolbarButton>
        }
      />
      <TooltipContent className="dsh-wv-tooltip" side="bottom" sideOffset={6}>
        {label}
      </TooltipContent>
    </Tooltip>
  )
}

export interface ModeSelectOption<T extends string> {
  readonly value: T
  readonly label: string
  readonly disabled?: boolean
}

export function ModeSelect<T extends string>(props: {
  readonly value: T
  readonly label: string
  readonly disabled?: boolean
  readonly options: readonly ModeSelectOption<T>[]
  readonly onValueChange: (value: T) => void
}) {
  const { value, label, disabled, options, onValueChange } = props
  const items = options.map((option) => ({
    value: option.value,
    label: option.label,
    ...(option.disabled ? { disabled: true } : {}),
  }))

  return (
    <Select<T>
      value={value}
      disabled={disabled}
      items={items}
      onValueChange={(next) => {
        if (next && next !== value) onValueChange(next)
      }}
    >
      <SelectTrigger className="dsh-wv-mode-trigger" aria-label={label}>
        <SelectValue />
        <ChevronIcon size={12} className="dsh-wv-mode-chevron" />
      </SelectTrigger>
      <SelectContent className="dsh-wv-select-content" side="bottom" align="start" sideOffset={4}>
        {options.map((option) => (
          <SelectItem
            key={option.value}
            value={option.value}
            disabled={option.disabled}
            className="dsh-wv-select-item"
          >
            <SelectItemIndicator className="dsh-wv-select-check">
              <CheckIcon size={12} />
            </SelectItemIndicator>
            <SelectItemText>{option.label}</SelectItemText>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
