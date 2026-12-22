/**
 * One host's per-turn counters and taint, shared by its hooks and its MCP
 * session (Task 18). Session counts live as long as the host.
 */
export class TurnState {
  private currentTurn = ''
  searches = { turn: 0, session: 0 }
  toolCallsThisTurn = 0
  /** The turn read untrusted content, or Core sent it tainted. */
  untrusted = false

  get turnId(): string {
    return this.currentTurn
  }

  /** A new turn: turn counters to zero, and Core's taint for the session. */
  beginTurn(turnId: string, untrusted: boolean): void {
    this.currentTurn = turnId
    this.searches.turn = 0
    this.toolCallsThisTurn = 0
    this.untrusted = untrusted
  }

  addSearches(n: number): void {
    this.searches.turn += n
    this.searches.session += n
  }

  markUntrusted(): void {
    this.untrusted = true
  }
}
