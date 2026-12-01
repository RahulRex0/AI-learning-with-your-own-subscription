import type { ReasoningEffort } from '../shared/protocol'

const labels: Record<ReasoningEffort, string> = {
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
}

export function ReasoningEffortOptions({ efforts, defaultEffort }: {
  efforts: readonly ReasoningEffort[]
  defaultEffort?: ReasoningEffort
}) {
  return <>
    <option value="">Model default{defaultEffort && ` (${labels[defaultEffort]})`}</option>
    {efforts.map(effort => <option key={effort} value={effort}>{labels[effort]}</option>)}
  </>
}
