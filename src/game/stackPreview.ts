import { GameState } from './gameState';
import { isPlayable } from './gameRules';

// These functions only produce temporary visuals. Server state always replaces them.
export function previewStackAdd(state: GameState, playerId: number, cardIndex: number): GameState | null {
  const playerIndex = state.players.findIndex(player => player.id === playerId);
  const player = state.players[playerIndex];
  const card = player?.hand[cardIndex];
  if (!card || state.players[state.turnIndex]?.id !== playerId || !isPlayable(state, card)) return null;

  const matchingCards = player.hand.filter(inHand => inHand.value === card.value).length;
  const startsStack = card.value === 'jack' || matchingCards > 1;
  if (state.stack.length === 0 && !startsStack) return null;

  const hand = [...player.hand];
  hand.splice(cardIndex, 1);
  return {
    ...state,
    stack: [...state.stack, card],
    players: state.players.map((entry, index) => index === playerIndex ? { ...entry, hand } : entry),
  };
}

export function previewCardPlay(state: GameState, playerId: number, cardId: string): { state: GameState; stacks: boolean } | null {
  const player = state.players.find(entry => entry.id === playerId);
  const cardIndex = player?.hand.findIndex(card => card.id === cardId) ?? -1;
  const card = player?.hand[cardIndex];
  if (!card || state.players[state.turnIndex]?.id !== playerId || !isPlayable(state, card)) return null;

  const stacked = previewStackAdd(state, playerId, cardIndex);
  if (stacked) return { state: stacked, stacks: true };

  const hand = [...player!.hand];
  hand.splice(cardIndex, 1);
  return {
    stacks: false,
    state: {
      ...state,
      discard: [...state.discard, card],
      players: state.players.map(entry => entry.id === playerId ? { ...entry, hand } : entry),
    },
  };
}

export function previewStackUndo(state: GameState, playerId: number, stackIndexOrCardId: number | string): GameState | null {
  const playerIndex = state.players.findIndex(player => player.id === playerId);
  const stackIndex = typeof stackIndexOrCardId === 'string'
    ? state.stack.findIndex(card => card.id === stackIndexOrCardId)
    : stackIndexOrCardId;
  const card = state.stack[stackIndex];
  if (playerIndex < 0 || !card || state.players[state.turnIndex]?.id !== playerId) return null;

  return {
    ...state,
    stack: state.stack.filter((_, index) => index !== stackIndex),
    players: state.players.map((player, index) => index === playerIndex
      ? { ...player, hand: [...player.hand, card] }
      : player),
  };
}

export function previewStackCommit(state: GameState, playerId: number): GameState | null {
  if (state.players[state.turnIndex]?.id !== playerId || state.stack.length === 0) return null;
  return {
    ...state,
    discard: [...state.discard, ...state.stack],
    stack: [],
  };
}
