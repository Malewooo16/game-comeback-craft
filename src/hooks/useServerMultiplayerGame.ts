// Updated multiplayer hook that uses Pusher-based sync
import { useState, useCallback, useRef, useEffect } from 'react';
import { getServerClient } from '../services/serverClient';
import { GameState, Card, Player } from '../game/gameState';
import * as rules from '../game/gameRules';
import { previewCardPlay, previewStackCommit, previewStackUndo } from '../game/stackPreview';
import { GameMove, ServerMessage } from '@/types/server';

export interface ServerMultiplayerGameConfig {
  gameId: string;
  localPlayerId: number;
  players: Player[];
}

export function useServerMultiplayerGame(config: ServerMultiplayerGameConfig) {
  const clientRef = useRef(getServerClient());
  const [state, setState] = useState<GameState | null>(null);
  const [, setTick] = useState(0);
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState('Connecting to server...');
  const [modal, setModal] = useState<{ title: string; message: string } | null>(null);
  const [isConnected, setIsConnected] = useState(false);
  const [isPendingMove, setIsPendingMove] = useState(false);
  const [rematchStatus, setRematchStatus] = useState<'idle' | 'requesting' | 'waiting' | 'offer' | 'declined'>('idle');
  const [pendingRematchOpponent, setPendingRematchOpponent] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout>>();
  const moveSequence = useRef(0);
  const lastProcessedServerVersion = useRef<number>(-1);
  const moveInFlight = useRef(false);
  const confirmedStateRef = useRef<GameState | null>(null);
  const displayedStateRef = useRef<GameState | null>(null);
  const pendingPreviewsRef = useRef<Array<{
    actionId: string;
    apply: (confirmed: GameState) => GameState | null;
    completesTurn: boolean;
  }>>([]);
  const stackQueueRef = useRef<Promise<void>>(Promise.resolve());
  const stackQueueGenerationRef = useRef(0);

  const renderPending = useCallback((confirmed: GameState) => {
    const displayed = pendingPreviewsRef.current.reduce(
      (current, preview) => preview.apply(current) ?? current,
      confirmed,
    );
    displayedStateRef.current = displayed;
    setState(displayed);
    return displayed;
  }, []);

  const showStackPreview = useCallback((actionId: string, apply: (confirmed: GameState) => GameState | null, completesTurn = false) => {
    pendingPreviewsRef.current.push({ actionId, apply, completesTurn });
    if (confirmedStateRef.current) renderPending(confirmedStateRef.current);
  }, [renderPending]);

  const clearStackPreview = useCallback((actionId: string) => {
    const index = pendingPreviewsRef.current.findIndex(preview => preview.actionId === actionId);
    if (index < 0) return;
    pendingPreviewsRef.current.splice(index, 1);
    if (confirmedStateRef.current) renderPending(confirmedStateRef.current);
  }, [renderPending]);
  
  // Animation triggers - consumed when shown
  const [animTriggers, setAnimTriggers] = useState<{
    stackPlayed?: boolean;
    cardPlayed?: boolean;
    turnChange?: boolean;
    penaltyApplied?: boolean;
  }>({});
  
  const onChange = useCallback(() => {
    setTick(t => t + 1);
  }, []);

  // Initialize Pusher connection
  useEffect(() => {
    let disposed = false;
    let cleanupListeners: (() => void) | undefined;
    const initPusher = async () => {
      try {
        const client = clientRef.current;
        const initialState = await client.joinGame(config.gameId, config.localPlayerId);
        if (disposed) return;
        confirmedStateRef.current = initialState;
        displayedStateRef.current = initialState;
        setState(initialState);
        setIsConnected(true);
        
        // Only update status if players exist
        if (initialState.players && initialState.players.length > initialState.turnIndex) {
          setStatusMsg(`${initialState.players[initialState.turnIndex].name}'s turn`);
        } else {
          setStatusMsg('Waiting for game to start...');
        }

        // Listen for game state updates via Pusher
        const unsubscribeState = client.on('game-state', (updatedState: GameState) => {
          console.log('State update from Pusher', { 
            over: updatedState.over, 
            lastActionId: updatedState.lastActionId,
            serverVersion: updatedState.version,
            pendingCount: moveInFlight.current ? 1 : 0
          });
          
          // STALE UPDATE DETECTION - Ignore old versions
          if (updatedState.version !== undefined) {
            if (updatedState.version <= lastProcessedServerVersion.current) {
              console.log(`[Reconcile] Stale update ignored: server v${updatedState.version} <= processed v${lastProcessedServerVersion.current}`);
              return;
            }
            lastProcessedServerVersion.current = updatedState.version;
          }
          
          confirmedStateRef.current = updatedState;
          const confirmedPreviewIndex = pendingPreviewsRef.current.findIndex(
            preview => preview.actionId === updatedState.lastActionId,
          );
          if (confirmedPreviewIndex >= 0) {
            pendingPreviewsRef.current.splice(0, confirmedPreviewIndex + 1);
          }
          const reconciledState = pendingPreviewsRef.current.reduce(
            (current, preview) => preview.apply(current) ?? current,
            updatedState,
          );
          displayedStateRef.current = reconciledState;

          setState(prevState => {
            // If we were in a "Game Over" state and the new state is NOT over,
            // it means a new round or rematch has started. Reset UI states.
            if (prevState?.over && !reconciledState.over) {
              console.log('[State] Game over -> not over, resetting UI');
              setRematchStatus('idle');
              setModal(null);
              setPendingRematchOpponent(null);
              setToastMsg(null); // Clear any stale notifications
              clearTimeout(toastTimer.current);
            }

            // Also clear toast when new round starts (even if not from game over)
            // but only if there's a fresh lastActionId for this round
            if (!prevState?.over && !reconciledState.over && reconciledState.lastActionId) {
              // New move in progress - keep toast handling normal
            }

            // Detect animation triggers
            const triggers: typeof animTriggers = {};
            if (prevState) {
              // Stack played - server stack went from non-empty to empty
              if (prevState.stack.length > 0 && reconciledState.stack.length === 0) {
                triggers.stackPlayed = true;
              }
              // Card played - check if any player's hand changed unexpectedly
              if (prevState.turnIndex !== reconciledState.turnIndex) {
                triggers.turnChange = true;
              }
              // Penalty changed
              if (prevState.pending !== reconciledState.pending) {
                triggers.penaltyApplied = true;
              }
            }
            if (Object.keys(triggers).length > 0) {
              setAnimTriggers(triggers);
            }

            return reconciledState;
          });
          
          setIsPendingMove(moveInFlight.current || pendingPreviewsRef.current.some(preview => preview.completesTurn));
          
          // Only show toast for new messages (not stale ones from previous game/round)
          if (updatedState.lastActionMessage) {
            setToastMsg(updatedState.lastActionMessage);
            clearTimeout(toastTimer.current);
            toastTimer.current = setTimeout(() => setToastMsg(null), 1500);
          } else {
            // Clear toast when there's no message (e.g., new round started)
            setToastMsg(null);
            clearTimeout(toastTimer.current);
          }

          // Handle game over state
          if (updatedState.over) {
            console.log('[State] Game is over, checking modal state');
            
            // Determine winner from state
            let winner = updatedState.players.find(p => p.hand.length === 0 && !p.victoryDrawPending && !p.isEliminated);
            if (!winner) {
              const activePlayers = updatedState.players.filter(p => !p.isEliminated);
              if (activePlayers.length === 1) {
                winner = activePlayers[0];
              }
            }
            
            const newTitle = winner?.id === config.localPlayerId ? 'You Win!' : (winner?.name || 'Someone') + ' Wins!';
            console.log('[State] Winner:', winner?.name, 'Local player:', config.localPlayerId, 'Title:', newTitle);
            
            // ALWAYS set the modal when game is over, unless there's already a game over modal
            // This ensures both winner and loser see the modal
            setModal(prevModal => {
              // If already showing a game over modal, keep it
              if (prevModal && prevModal.title.match(/You Win!|Wins!|Game Over|Rematch/)) {
                console.log('[State] Keeping existing modal:', prevModal.title);
                return prevModal;
              }
              
              // Also preserve other important modals (like Rules)
              if (prevModal && prevModal.title === '📖 Rules') {
                return prevModal;
              }
              
              console.log('[State] Setting new game over modal:', newTitle);
              return {
                title: newTitle,
                message: winner?.id === config.localPlayerId 
                  ? 'Congratulations! You won the game!' 
                  : `${winner?.name || 'Someone'} won the game. Better luck next time!`,
              };
            });
            setStatusMsg('Game Over');
          } else if (updatedState.players && updatedState.players.length > updatedState.turnIndex) {
            const currentPlayer = updatedState.players[updatedState.turnIndex];
            setStatusMsg(`${currentPlayer.name}'s turn`);
            
            if (currentPlayer.id === config.localPlayerId && currentPlayer.victoryDrawPending) {
              setToastMsg('Victory Draw! Draw one card to confirm win.');
            }
          }
          onChange();
        });

        // Listen for invalid moves
        const unsubscribeInvalid = client.on('invalid-move', (message: ServerMessage) => {
          // Only show toast if the invalid move was made by the local player
          if (message.playerId === config.localPlayerId) {
            setToastMsg(message.error || 'Invalid move');
            setIsPendingMove(false);
            clearTimeout(toastTimer.current);
            toastTimer.current = setTimeout(() => setToastMsg(null), 1900);
          }
        });

        // Listen for player joined
        const unsubscribeJoined = client.on('player-joined', (player: any) => {
          setToastMsg(`${player.name} joined!`);
          clearTimeout(toastTimer.current);
          toastTimer.current = setTimeout(() => setToastMsg(null), 1900);
        });

        // Listen for rematch request (ignore if from self)
        const unsubscribeRematchRequest = client.on('rematch-request', (data: { requesterId: number; requesterName: string }) => {
          // Ignore if the request is from ourselves
          if (data.requesterId === config.localPlayerId) {
            console.log('[useServerMultiplayerGame] Ignoring own rematch request');
            return;
          }
          console.log('[useServerMultiplayerGame] Rematch request from:', data.requesterName);
          setPendingRematchOpponent(data.requesterName);
          setRematchStatus('offer');
          setModal({
            title: 'Rematch Request',
            message: `${data.requesterName} wants a rematch! Do you accept?`,
          });
        });

        // Listen for rematch response (ignore if from self)
        const unsubscribeRematchResponse = client.on('rematch-response', async (data: { accepted: boolean; responderId: number; newGameId?: string }) => {
          // Ignore if the response is from ourselves
          if (data.responderId === config.localPlayerId) {
            console.log('[useServerMultiplayerGame] Ignoring own rematch response');
            return;
          }
          console.log('[useServerMultiplayerGame] Rematch response:', data);
          if (data.accepted && data.newGameId) {
            // Rematch accepted - disconnect from old game first, then navigate
            setRematchStatus('idle');
            setModal(null);
            try {
              await clientRef.current.disconnect();
            } catch (e) {
              console.log('[useServerMultiplayerGame] Disconnect error (ignoring):', e);
            }
            // Reopen the new saved table at its permanent URL.
            setTimeout(() => {
              window.location.href = `/game/${encodeURIComponent(data.newGameId!)}`;
            }, 100);
          } else {
            // Rematch declined - navigate to main menu
            setRematchStatus('idle');
            setModal(null);
            window.location.href = '/';
          }
        });

        // Listen for rematch cancelled (ignore if from self)
        const unsubscribeRematchCancelled = client.on('rematch-cancelled', (data: { playerId: number; playerName: string }) => {
          // Ignore if the cancellation is from ourselves
          if (data.playerId === config.localPlayerId) {
            console.log('[useServerMultiplayerGame] Ignoring own rematch cancellation');
            return;
          }
          console.log('[useServerMultiplayerGame] Rematch cancelled by:', data.playerName);
          setRematchStatus('idle');
          setPendingRematchOpponent(null);
          setToastMsg(`${data.playerName} cancelled the rematch request`);
          clearTimeout(toastTimer.current);
          toastTimer.current = setTimeout(() => setToastMsg(null), 2000);
        });

        client.emitGameState(initialState);

        // Catch events missed while the subscription was being established.
        let catchUpInFlight = false;
        const catchUp = async () => {
          if (catchUpInFlight || disposed) return;
          catchUpInFlight = true;
          try {
            const latest = await client.syncRequest();
            if (!disposed && (latest.version ?? 0) > lastProcessedServerVersion.current) {
              client.emitGameState(latest);
            }
          } catch (error) {
            console.error('Game state catch-up failed:', error);
          } finally {
            catchUpInFlight = false;
          }
        };
        void catchUp();
        const interval = setInterval(catchUp, 1000);

        // Cleanup
        cleanupListeners = () => {
          clearInterval(interval);
          unsubscribeState();
          unsubscribeInvalid();
          unsubscribeJoined();
          unsubscribeRematchRequest();
          unsubscribeRematchResponse();
          unsubscribeRematchCancelled();
        };
      } catch (error) {
        console.error('Failed to connect:', error);
        setStatusMsg('Failed to connect to server');
        setIsConnected(false);
      }
    };

    initPusher();

    return () => {
      disposed = true;
      cleanupListeners?.();
      clientRef.current?.disconnect();
    };
  }, [config.gameId, config.localPlayerId, onChange]);

  // syncRequest must be defined before other move functions that use it
  const syncRequest = useCallback(async () => {
    try {
      const syncedState = await clientRef.current.syncRequest();
      clientRef.current.emitGameState(syncedState);
    } catch (error) {
      console.error('Failed to request sync:', error);
      setToastMsg('Failed to sync with server');
    }
  }, []);

  const queueStackMove = useCallback((
    actionId: string,
    move: GameMove,
    apply: (confirmed: GameState) => GameState | null,
    completesTurn = false,
  ) => {
    showStackPreview(actionId, apply, completesTurn);
    if (completesTurn) setIsPendingMove(true);
    const generation = stackQueueGenerationRef.current;
    stackQueueRef.current = stackQueueRef.current.then(async () => {
      if (generation !== stackQueueGenerationRef.current) return;
      try {
        await clientRef.current.sendMove(move);
      } catch (error) {
        stackQueueGenerationRef.current++;
        pendingPreviewsRef.current = [];
        if (confirmedStateRef.current) renderPending(confirmedStateRef.current);
        setToastMsg(error instanceof Error ? error.message : 'Stack move failed');
        await syncRequest();
      } finally {
        clearStackPreview(actionId);
        if (pendingPreviewsRef.current.length === 0) setIsPendingMove(false);
      }
    });
  }, [showStackPreview, clearStackPreview, renderPending, syncRequest]);

  const playCard = useCallback(
    async (cardIndex: number, clickedCardId?: string) => {
      const displayed = displayedStateRef.current ?? state;
      const hand = displayed?.players.find(player => player.id === config.localPlayerId)?.hand;
      // A second click can arrive before React redraws the hand. In an active
      // stack, the card now occupying that position is the intended next card.
      const staleCardClick = clickedCardId && !hand?.some(card => card.id === clickedCardId);
      const cardId = staleCardClick && displayed?.stack.length
        ? hand?.[cardIndex]?.id
        : clickedCardId ?? hand?.[cardIndex]?.id;
      if (!displayed || !cardId || moveInFlight.current) return;
      const prediction = previewCardPlay(displayed, config.localPlayerId, cardId);
      if (!prediction) return;
      const actionId = `play-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
      const move: GameMove = {
        gameId: config.gameId, playerId: config.localPlayerId,
        moveType: 'play', payload: { cardId }, timestamp: Date.now(),
        clientSequence: moveSequence.current++, actionId,
      };
      const apply = (confirmed: GameState) => previewCardPlay(confirmed, config.localPlayerId, cardId)?.state ?? null;
      if (prediction.stacks) {
        queueStackMove(actionId, move, apply);
        return;
      }
      if (pendingPreviewsRef.current.length > 0) return;
      moveInFlight.current = true;
      setIsPendingMove(true);
      showStackPreview(actionId, apply);
      try {
        await clientRef.current.sendMove(move);
      } catch (error) {
        console.error('Failed to send move:', error);
        setToastMsg(error instanceof Error ? error.message : 'Move failed');
        clearStackPreview(actionId);
        await syncRequest();
      } finally {
        clearStackPreview(actionId);
        moveInFlight.current = false;
        setIsPendingMove(false);
      }
    },
    [state, config.gameId, config.localPlayerId, queueStackMove, showStackPreview, clearStackPreview, syncRequest],
  );

  const playStack = useCallback(() => {
    const displayed = displayedStateRef.current ?? state;
    if (!displayed || displayed.stack.length === 0 || moveInFlight.current || isPendingMove) return;
    const actionId = `playStack-${Date.now()}`;
    const wildSuit = displayed.wildSuit ||
      (displayed.stack.some(card => card.value === 'jack' || card.value === 'joker') ? 'hearts' : null);
    queueStackMove(actionId, {
      gameId: config.gameId, playerId: config.localPlayerId,
      moveType: 'playStack', payload: { wildSuit }, timestamp: Date.now(),
      clientSequence: moveSequence.current++, actionId,
    }, confirmed => previewStackCommit(confirmed, config.localPlayerId), true);
    setAnimTriggers({ stackPlayed: true });
  }, [state, isPendingMove, config.gameId, config.localPlayerId, queueStackMove]);


  const undoStackCard = useCallback((stackIndex: number, clickedCardId?: string) => {
    const displayed = displayedStateRef.current ?? state;
    if (!displayed || moveInFlight.current || isPendingMove) return;
    const cardId = clickedCardId ?? displayed.stack[stackIndex]?.id;
    if (!cardId) {
      setToastMsg('Invalid stack index');
      return;
    }
    const actionId = `undo-${Date.now()}`;
    queueStackMove(actionId, {
      gameId: config.gameId, playerId: config.localPlayerId,
      moveType: 'undoStack', payload: { cardId }, timestamp: Date.now(),
      clientSequence: moveSequence.current++, actionId,
    }, confirmed => previewStackUndo(confirmed, config.localPlayerId, cardId));
  }, [state, isPendingMove, config.gameId, config.localPlayerId, queueStackMove]);



  const drawCard = useCallback(async () => {
    if (!state || moveInFlight.current || pendingPreviewsRef.current.length > 0) return;
    moveInFlight.current = true;
    setIsPendingMove(true);
    try {
      const actionId = `draw-${Date.now()}`;
      const sequence = moveSequence.current++;
      const networkMove = {
        gameId: config.gameId,
        playerId: config.localPlayerId,
        moveType: 'draw' as const,
        payload: {},
        timestamp: Date.now(),
        clientSequence: sequence,
        actionId,
      };

      await clientRef.current.sendMove(networkMove);
    } catch (error) {
      console.error('Failed to send move:', error);
      setToastMsg(error instanceof Error ? error.message : 'Failed to draw card');
      await syncRequest();
    } finally {
      moveInFlight.current = false;
      setIsPendingMove(false);
    }
  }, [state, config.gameId, config.localPlayerId, syncRequest]);

  const callLastCard = useCallback(async () => {
    if (!state || moveInFlight.current || pendingPreviewsRef.current.length > 0) return;
    moveInFlight.current = true;
    setIsPendingMove(true);
    try {
      const actionId = `call-${Date.now()}`;
      const sequence = moveSequence.current++;
      const networkMove = {
        gameId: config.gameId,
        playerId: config.localPlayerId,
        moveType: 'callLastCard' as const,
        payload: {},
        timestamp: Date.now(),
        clientSequence: sequence,
        actionId,
      };

      await clientRef.current.sendMove(networkMove);
    } catch (error) {
      console.error('Failed to send move:', error);
      setToastMsg(error instanceof Error ? error.message : 'Failed to call Last Card');
      await syncRequest();
    } finally {
      moveInFlight.current = false;
      setIsPendingMove(false);
    }
  }, [state, config.gameId, config.localPlayerId, syncRequest]);

  const rotateHand = useCallback((d: number) => {
    setState(prevState => {
      if (!prevState) return prevState;
      const newState = { ...prevState };
      const player = newState.players.find(p => p.id === config.localPlayerId);
      if (player) {
        const n = player.hand.length;
        if (n > 0) {
          newState.offset = ((newState.offset + d) + n) % n;
        }
      }
      return newState;
    });
  }, [config.localPlayerId]);

  const canCallLastCard = useCallback((player: Player) => {
    return rules.canCallLastCard(player);
  }, []);

  const isPlayable = useCallback((card: Card) => {
    if (!state) return false;
    return rules.isPlayable(state, card);
  }, [state]);

  const getLocalPlayerIndex = useCallback((players: any[], playerId: number) => {
    return players.findIndex(p => p.id === playerId);
  }, []);

  const leaveGame = useCallback(async () => {
    console.log('[useServerMultiplayerGame] leaveGame called');
    try {
      const token = localStorage.getItem('token');
      if (!token) {
        console.error('[useServerMultiplayerGame] No token found for leaveGame');
        return;
      }
      
      const response = await fetch(`${import.meta.env.VITE_SERVER_URL || 'http://localhost:3001'}/api/games/${config.gameId}/leave`, {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({ playerId: config.localPlayerId }),
        credentials: 'include',
      });
      
      console.log('[useServerMultiplayerGame] leaveGame response:', response.status);
      if (!response.ok) {
        const errorData = await response.json();
        console.error('[useServerMultiplayerGame] leaveGame failed:', errorData);
      }
    } catch (error) {
      console.error('[useServerMultiplayerGame] Failed to leave game on server:', error);
    }
  }, [config.gameId, config.localPlayerId]);

  const requestRematch = useCallback(async () => {
    if (rematchStatus !== 'idle') return;
    
    setRematchStatus('requesting');
    setModal({
      title: 'Rematch Requested',
      message: 'Waiting for opponent...',
    });
    
    try {
      await clientRef.current.requestRematch();
      setRematchStatus('waiting');
    } catch (error) {
      console.error('[useServerMultiplayerGame] Failed to request rematch:', error);
      setRematchStatus('idle');
      setModal(null);
      setToastMsg('Failed to send rematch request');
      clearTimeout(toastTimer.current);
      toastTimer.current = setTimeout(() => setToastMsg(null), 2000);
    }
  }, [rematchStatus]);

  const pendingRematchGameId = useRef<string | null>(null);

  const acceptRematch = useCallback(async () => {
    try {
      // Show loading immediately before server response
      setModal({
        title: 'Starting Rematch...',
        message: 'Connecting to new game...',
      });
      // Send accept request - server returns new game ID in response payload
      const response = await clientRef.current.respondRematch(true);
      if (response?.newGameId) {
        pendingRematchGameId.current = response.newGameId;
        // Direct navigate with the game ID
        setTimeout(() => {
          window.location.href = `/game/${encodeURIComponent(response.newGameId!)}`;
        }, 500);
      } else {
        // Fallback: navigate to main which checks active sessions
        setTimeout(() => {
          window.location.href = '/';
        }, 1500);
      }
    } catch (error) {
      console.error('[useServerMultiplayerGame] Failed to accept rematch:', error);
      setModal(null);
      setToastMsg('Failed to accept rematch');
      clearTimeout(toastTimer.current);
      toastTimer.current = setTimeout(() => setToastMsg(null), 2000);
    }
  }, [config.localPlayerId]);

  const declineRematch = useCallback(async () => {
    try {
      await clientRef.current.respondRematch(false);
      setModal(null);
      setRematchStatus('idle');
      setPendingRematchOpponent(null);
    } catch (error) {
      console.error('[useServerMultiplayerGame] Failed to decline rematch:', error);
    }
  }, []);

  const cancelRematch = useCallback(async () => {
    if (rematchStatus !== 'waiting' && rematchStatus !== 'requesting') return;
    
    try {
      await clientRef.current.cancelRematch();
    } catch (error) {
      console.error('[useServerMultiplayerGame] Failed to cancel rematch:', error);
    }
    
    setRematchStatus('idle');
    setModal(null);
  }, [rematchStatus]);

  const consumeAnimTrigger = useCallback(() => {
    setAnimTriggers({});
  }, []);

  const is1v1 = state && state.players && state.players.length === 2;

  return {
    state,
    toastMsg,
    statusMsg,
    modal,
    setModal,
    isConnected,
    isPending: isPendingMove,
    playCard,
    playStack,
    undoStackCard,
    drawCard,
    callLastCard,
    rotateHand,
    canCallLastCard,
    isPlayable,
    syncRequest,
    leaveGame,
    is1v1,
    rematchStatus,
    pendingRematchOpponent,
    requestRematch,
    acceptRematch,
    declineRematch,
    cancelRematch,
    animTriggers,
  };
}
