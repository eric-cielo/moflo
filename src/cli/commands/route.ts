/**
 * `flo route` is retired (#1551). Coverage analysis, its one working
 * subcommand, is `flo hooks coverage-route`, `coverage-suggest` and
 * `coverage-gaps`.
 */

import { AGENT_SELECTOR_RETIRED } from '../mcp-tools/retired-tools.js';
import { retiredCommand } from './retired.js';

export const routeCommand = retiredCommand(
  'route',
  `${AGENT_SELECTOR_RETIRED} For test coverage, use "flo hooks coverage-gaps".`,
);

export default routeCommand;
