import { useState, useEffect, useMemo, useRef } from 'react';
import { useGame } from '../context/GameContext';
import { GameStatus } from '../types/game';
import { selectCitiesForLevel } from '../data/cities';
import { calculateDistance } from '../utils/distance';
import { calculateScore, getLevelThreshold, getLevelStars, STREAK_SCORE, STREAK_MIN, STREAK_BONUS } from '../utils/scoring';
import { loadProgress, recordLevelPassed, clearProgress, type SoloProgress } from '../utils/progress';
import { sfx } from '../utils/sound';
import JourneyMap from './JourneyMap';
import MuteButton from './MuteButton';
import { useSocket } from '../hooks/useSocket';
import { useSocketEvent } from '../hooks/useSocketEvent';
import { SOCKET_EVENTS } from '../types/socket-events';
import { useRoomRejoin } from '../hooks/useRoomRejoin';
import { leaveRoomOnServer } from '../utils/leaveRoom';
import { toast } from 'sonner';
import InteractiveMap from './InteractiveMap';
import GameInfoCard from './GameInfoCard';
import CityPrompt from './CityPrompt';
import LevelAnnouncement from './LevelAnnouncement';
import ConfirmButton from './ConfirmButton';
import RoundResults from './RoundResults';
import LevelComplete from './LevelComplete';
import MultiplayerTimer from './MultiplayerTimer';
import WaitingIndicator from './WaitingIndicator';
import MultiplayerRoundResults from './MultiplayerRoundResults';
import MultiplayerGameComplete from './MultiplayerGameComplete';
import DisconnectedPlayerModal from './DisconnectedPlayerModal';

interface GameProps {
  /** Callback to navigate back to main menu */
  onBackToMainMenu?: () => void;
  /** Callback to navigate to room lobby */
  onBackToLobby?: () => void;
}

/**
 * Internal GameContent component that uses the game context.
 * This is separated from Game to allow the provider to wrap it.
 */
function GameContent({ onBackToMainMenu, onBackToLobby }: GameProps) {
  const { state, dispatch } = useGame();
  const { state: socketState } = useSocket();
  const socket = socketState.socket;

  // Take the seat back automatically after a dropped connection mid-game
  useRoomRejoin('Game');

  /**
   * Leave the multiplayer room for good: tell the server (so it stops waiting
   * for this player), forget the reconnect token, then reset local state.
   */
  const leaveMultiplayerRoom = () => {
    leaveRoomOnServer(socket, state.currentRoom?.code);
    dispatch({ type: 'LEAVE_ROOM' });
  };

  const [currentGuess, setCurrentGuess] = useState<{ lat: number; lng: number } | null>(null);
  const [mapKey, setMapKey] = useState(0); // Key to force map remount
  // Level announcement and city prompt - both start hidden, shown after game starts
  const [showLevelAnnouncement, setShowLevelAnnouncement] = useState(false);
  const [showAnimatedPrompt, setShowAnimatedPrompt] = useState(false);
  const [animationCompleted, setAnimationCompleted] = useState(false);
  // Store pending round start data until city animation completes
  const [pendingRoundStart, setPendingRoundStart] = useState<{
    roundNumber: number;
    startTime: number;
    timerDuration: number;
  } | null>(null);

  // Disconnection modal state
  const [showDisconnectedModal, setShowDisconnectedModal] = useState(false);
  const [disconnectedPlayerName, setDisconnectedPlayerName] = useState('');

  // Rematch countdown state
  const [rematchCountdown, setRematchCountdown] = useState<number | null>(null);

  /**
   * Handle pin placement on the map.
   * Stores the guess coordinates in local state to enable the confirm button.
   */
  const handlePinPlaced = (position: { lat: number; lng: number }) => {
    setCurrentGuess(position);
    if (state.gameMode === 'single-player') sfx.pin();
  };

  /**
   * Handle guess confirmation.
   * For single-player: Calculates distance and score locally.
   * For multiplayer: Emits guess to server for validation.
   */
  const handleConfirmGuess = () => {
    if (!currentGuess) return;

    if (state.gameMode === 'multiplayer') {
      // Multiplayer: Emit to server instead of calculating locally
      socket?.emit(SOCKET_EVENTS.GAME_GUESS_SUBMITTED, {
        roomCode: state.currentRoom?.code,
        roundNumber: state.multiplayerGameState?.currentRound,
        guess: currentGuess,
        timestamp: Date.now(),
      });

      // Update local state to show waiting indicator
      dispatch({
        type: 'MULTIPLAYER_GUESS_SUBMITTED',
        payload: { guess: currentGuess },
      });

      // Clear current guess
      setCurrentGuess(null);
    } else {
      // Single-player: Calculate locally (existing logic)
      const currentCity = state.selectedCities[state.currentRound - 1];
      if (!currentCity) return;

      // Calculate distance using Haversine formula
      const distance = calculateDistance(
        currentGuess.lat,
        currentGuess.lng,
        currentCity.latitude,
        currentCity.longitude
      );

      // 0-1000, scaled to the size of the city's country (see utils/scoring)
      const score = calculateScore(distance, currentCity.scaleKm);

      // Streak: from the STREAK_MIN-th excellent guess in a row, each one earns a bonus
      const bonus = score >= STREAK_SCORE && state.streak + 1 >= STREAK_MIN ? STREAK_BONUS : 0;

      // Dispatch SUBMIT_GUESS action to update game state
      dispatch({
        type: 'SUBMIT_GUESS',
        payload: {
          guess: currentGuess,
          distance,
          score,
          bonus,
        },
      });

      // Clear current guess
      setCurrentGuess(null);
    }
  };

  /**
   * Handle continuing to next round after viewing results.
   */
  const handleContinue = () => {
    // Dispatch NEXT_ROUND action
    dispatch({ type: 'NEXT_ROUND' });

    // Reset map by forcing remount
    setMapKey(prev => prev + 1);
    setCurrentGuess(null);
    setShowLevelAnnouncement(true); // Show level announcement
    setShowAnimatedPrompt(false); // City animation comes after
    setAnimationCompleted(false); // Reset animation state to prevent static prompt from flashing
  };

  /**
   * Handle restarting the current level after failing.
   */
  const handleRestartLevel = () => {
    const cities = selectCitiesForLevel(state.currentLevel);

    dispatch({
      type: 'RETRY_LEVEL',
      payload: { cities },
    });

    // Reset map
    setMapKey(prev => prev + 1);
    setCurrentGuess(null);
    // Show level announcement when restarting level
    setShowLevelAnnouncement(true);
    setShowAnimatedPrompt(false);
    setAnimationCompleted(false);
  };

  /**
   * Handle starting the game from READY state.
   */
  const handleStartGame = (level: number = 1) => {
    const cities = selectCitiesForLevel(level);

    dispatch({
      type: 'START_GAME',
      payload: { cities, level },
    });
    setMapKey(prev => prev + 1);
    setCurrentGuess(null);
    setShowLevelAnnouncement(true); // Show level announcement first
    setShowAnimatedPrompt(false); // City animation comes after
  };

  /**
   * Auto-start game for multiplayer mode.
   * In multiplayer, the backend will provide cities via game:started event.
   */
  useEffect(() => {
    if (state.gameMode === 'multiplayer' && state.gameStatus === GameStatus.READY) {
      // Auto-start the game with cities already in state OR select new ones
      if (state.selectedCities.length === 0) {
        const cities = selectCitiesForLevel(1);
        dispatch({
          type: 'START_GAME',
          payload: { cities },
        });
      }
    }
  }, [state.gameMode, state.gameStatus, state.selectedCities.length, dispatch]);

  /**
   * Listen to game:started event
   * Handles both initial game start and rematch auto-start
   */
  useSocketEvent<{
    roomCode: string;
    difficulty: string;
    timerDuration: number;
    cities: any[];
    roundNumber: number;
    totalRounds: number;
  }>('game:started', (data) => {
    if (state.gameMode !== 'multiplayer') return;

    console.log('[Game] Game started event received', data);

    // Clear rematch countdown state if present
    setRematchCountdown(null);
    setCurrentGuess(null);

    // Force map reset to ensure clean state
    setMapKey((prev) => prev + 1);

    dispatch({
      type: 'MULTIPLAYER_GAME_STARTED',
      payload: {
        cities: data.cities,
        difficulty: data.difficulty as 'easy' | 'medium' | 'hard',
        timerDuration: data.timerDuration,
        totalRounds: data.totalRounds,
      },
    });

    // Show animated city prompt for multiplayer
    setShowAnimatedPrompt(true);
    setAnimationCompleted(false); // Reset animation state
  });

  /**
   * Listen to round:started event (emitted by backend)
   */
  useSocketEvent<{
    roundNumber: number;
    startTime: number;
    timerDuration: number;
  }>('round:started', (data) => {
    if (state.gameMode !== 'multiplayer') return;

    // Reset map for new round (clears pins from previous round)
    setMapKey((prev) => prev + 1);
    setCurrentGuess(null);

    // Store round start data but don't set roundStartTime yet - wait for animation
    setPendingRoundStart({
      roundNumber: data.roundNumber,
      startTime: data.startTime,
      timerDuration: data.timerDuration,
    });

    // Update round number and other state, but without roundStartTime
    dispatch({
      type: 'MULTIPLAYER_ROUND_START',
      payload: {
        roundNumber: data.roundNumber,
        startTime: null, // Don't start timer yet
        timerDuration: data.timerDuration,
      },
    });

    // Show animated city prompt for new round
    setShowAnimatedPrompt(true);
    setAnimationCompleted(false); // Reset animation state for new round
  });

  /**
   * Listen to round:all_ready event (when all players click continue)
   */
  useSocketEvent<{
    roomCode: string;
    nextRound: number;
  }>('round:all_ready', (data) => {
    if (state.gameMode !== 'multiplayer') return;

    console.log('[Game] All players ready, advancing round', data);

    // The backend will emit round:started next, which will handle the state update
    // This event just lets us know everyone is ready
  });

  /**
   * Listen to game:player_guessed event
   */
  useSocketEvent<{
    playerId: string;
    playerName: string;
    hasGuessed: boolean;
  }>('game:player_guessed', (data) => {
    if (state.gameMode !== 'multiplayer') return;

    console.log('[Game] Player guessed', data);

    dispatch({
      type: 'MULTIPLAYER_PLAYER_GUESSED',
      payload: {
        playerId: data.playerId,
        playerName: data.playerName,
        hasGuessed: data.hasGuessed,
      },
    });
  });

  /**
   * Listen to game:roundComplete event (camelCase matches backend SOCKET_EVENTS.GAME_ROUND_COMPLETE)
   */
  useSocketEvent<{
    roundNumber: number;
    targetCity: {
      name: string;
      country: string;
      lat: number;
      lng: number;
    };
    results: any[];
    standings: any[];
  }>('game:roundComplete', (data) => {
    if (state.gameMode !== 'multiplayer') return;

    console.log('[Game] Round complete', data);

    dispatch({
      type: 'MULTIPLAYER_ROUND_COMPLETE',
      payload: {
        roundNumber: data.roundNumber,
        targetCity: data.targetCity,
        results: data.results,
        standings: data.standings,
      },
    });

    // Clear current guess
    setCurrentGuess(null);
  });

  /**
   * Listen to countdown:tick event for auto-advance countdown (backend emits this)
   */
  useSocketEvent<{ remainingSeconds: number }>('countdown:tick', (data) => {
    if (state.gameMode !== 'multiplayer') return;

    console.log('[Game] Countdown tick received:', data.remainingSeconds);

    dispatch({
      type: 'MULTIPLAYER_COUNTDOWN_TICK',
      payload: {
        remainingSeconds: data.remainingSeconds,
      },
    });
  });

  /**
   * Listen to game:complete event
   */
  useSocketEvent<{
    finalStandings: any[];
    winner: any;
  }>('game:complete', (data) => {
    if (state.gameMode !== 'multiplayer') return;

    console.log('[Game] Game complete', data);

    dispatch({
      type: 'MULTIPLAYER_GAME_COMPLETE',
      payload: {
        finalStandings: data.finalStandings,
        winner: data.winner,
      },
    });

    // Clear local state
    setCurrentGuess(null);
    setShowAnimatedPrompt(false);
  });

  /**
   * Listen to player:disconnected event
   */
  useSocketEvent<{ playerId: string; playerName: string }>('player:disconnected', (data) => {
    if (state.gameMode !== 'multiplayer') return;

    console.log('[Game] Player disconnected event received:', {
      data,
      currentPlayerId: socket?.id,
      isCurrentPlayer: data.playerId === socket?.id,
      gameStatus: state.gameStatus,
    });

    // CRITICAL FIX: Don't show disconnected modal for yourself!
    // This was causing both players to see the modal when the game started
    if (data.playerId === socket?.id) {
      console.log('[Game] Ignoring disconnect event for current player');
      return;
    }

    setDisconnectedPlayerName(data.playerName);
    setShowDisconnectedModal(true);

    toast.warning(`${data.playerName} has disconnected`);
  });

  /**
   * Listen to game:rematch event (deprecated - now using auto-start)
   * This event is no longer emitted but kept for backwards compatibility
   */
  useSocketEvent('game:rematch', () => {
    if (state.gameMode !== 'multiplayer') return;

    console.log('[Game] Rematch event received (deprecated) - resetting state');

    // Clear all local state
    setRematchCountdown(null);
    setCurrentGuess(null);
    setShowLevelAnnouncement(false);
    setShowAnimatedPrompt(true);
    setAnimationCompleted(false); // Reset animation state
    setShowDisconnectedModal(false);
    setDisconnectedPlayerName('');

    // Force map reset by incrementing key
    setMapKey((prev) => prev + 1);

    // Reset game state
    dispatch({ type: 'MULTIPLAYER_REMATCH' });

    // Do NOT navigate to lobby - game will auto-start
  });

  /**
   * REMOVED: Duplicate game:started listener
   * This was causing double event firing. The primary listener at line ~214 handles all game starts.
   */

  /**
   * Listen to rematch:statusUpdated event
   * Update rematch request status for players
   */
  useSocketEvent<{ playersReady: string[]; totalPlayers: number }>(
    'rematch:statusUpdated',
    (data) => {
      if (state.gameMode !== 'multiplayer') return;

      console.log('[Game] Rematch status updated:', data.playersReady);

      dispatch({
        type: 'MULTIPLAYER_REMATCH_STATUS_UPDATED',
        payload: { rematchRequests: data.playersReady },
      });
    }
  );

  /**
   * Listen to rematch:countdownStarted event
   * Start the countdown display
   */
  useSocketEvent<{ countdown: number }>('rematch:countdownStarted', (data) => {
    if (state.gameMode !== 'multiplayer') return;
    console.log('[Game] Rematch countdown started:', data.countdown);
    setRematchCountdown(data.countdown);
  });

  /**
   * Listen to rematch:countdownTick event
   * Update the countdown display
   */
  useSocketEvent<{ countdown: number }>('rematch:countdownTick', (data) => {
    if (state.gameMode !== 'multiplayer') return;
    console.log('[Game] Rematch countdown tick:', data.countdown);
    setRematchCountdown(data.countdown);
  });

  /**
   * Handle multiplayer timer expiration
   */
  const handleMultiplayerTimeUp = () => {
    console.log('[Game] Multiplayer timer expired');
    // Timer expiration is handled by the server
    // Server will emit game:roundComplete when time is up
  };

  /**
   * Keyboard shortcuts: Enter / Space confirms the placed pin, then advances to the next round.
   * Ignored while typing or when a button has focus (it handles the key itself).
   */
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const target = e.target as HTMLElement | null;
      if (target && target.closest('input, textarea, select, button, [contenteditable="true"]')) return;

      if (state.gameStatus === GameStatus.GUESSING && currentGuess && !state.multiplayerGameState?.hasGuessed) {
        e.preventDefault();
        handleConfirmGuess();
      } else if (state.gameMode === 'single-player' && state.gameStatus === GameStatus.ROUND_COMPLETE) {
        e.preventDefault();
        handleContinue();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  /**
   * Current city for the active round
   */
  const currentCity = state.selectedCities[
    state.gameMode === 'multiplayer'
      ? (state.multiplayerGameState?.currentRound || 1) - 1
      : state.currentRound - 1
  ];

  /**
   * Multiplayer guesses for the results map. Memoised so the countdown ticking
   * every second doesn't hand the map a new array (and restart its animations).
   * Colours follow the room's player order, so each player keeps one colour all game.
   */
  const roundResults = state.multiplayerGameState?.roundResults;
  const roomPlayers = state.currentRoom?.players;
  const showMultiplayerResults =
    state.gameMode === 'multiplayer' && state.gameStatus === GameStatus.ROUND_COMPLETE;
  const multiplayerGuesses = useMemo(() => {
    if (!showMultiplayerResults || !roundResults) return undefined;
    const colors = ['#3b82f6', '#10b981', '#a855f7', '#f97316', '#eab308'];
    return roundResults
      .filter(result => result.guess !== null) // Filter out null guesses
      .map((result, index) => {
        const seat = roomPlayers?.findIndex(p => p.id === result.playerId) ?? -1;
        return {
          playerId: result.playerId,
          playerName: result.playerName,
          guess: result.guess as { lat: number; lng: number },
          color: colors[(seat >= 0 ? seat : index) % colors.length],
          distance: result.distance || undefined,
        };
      });
  }, [showMultiplayerResults, roundResults, roomPlayers]);

  // Determine if we should show LEVEL_FAILED state
  const levelPassed =
    state.gameStatus === GameStatus.LEVEL_COMPLETE &&
    state.totalScore >= getLevelThreshold(state.currentLevel);

  // Determine if we should show LEVEL_FAILED state
  const levelFailed =
    state.gameStatus === GameStatus.LEVEL_COMPLETE &&
    state.totalScore < getLevelThreshold(state.currentLevel);

  // Record a finished solo level once: stars, best, and whether it unlocked a new level.
  // (computed into a ref so StrictMode's double effect run can't record it twice)
  const [levelResult, setLevelResult] = useState<{ stars: number; unlocked: boolean; newBest: boolean } | null>(null);
  const levelResultRef = useRef<{ stars: number; unlocked: boolean; newBest: boolean } | null>(null);
  useEffect(() => {
    if (state.gameMode !== 'single-player' || state.gameStatus !== GameStatus.LEVEL_COMPLETE) {
      levelResultRef.current = null;
      setLevelResult(null);
      return;
    }
    if (!levelResultRef.current) {
      const stars = getLevelStars(state.totalScore, getLevelThreshold(state.currentLevel));
      levelResultRef.current =
        stars === 0 ? { stars: 0, unlocked: false, newBest: false } : { stars, ...recordLevelPassed(state.currentLevel, stars) };
    }
    setLevelResult(levelResultRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.gameMode, state.gameStatus]);

  // Journey map: saved progress (re-read whenever the map shows) and the level the pin walks from.
  const [progress, setProgress] = useState<SoloProgress>(() => loadProgress());
  const [walkFrom, setWalkFrom] = useState<number | null>(null);
  useEffect(() => {
    if (state.gameStatus === GameStatus.READY) setProgress(loadProgress());
  }, [state.gameStatus]);

  const handleStartOver = () => {
    clearProgress();
    setWalkFrom(null);
    setProgress(loadProgress());
  };

  const backToJourney = (walk: boolean) => {
    setWalkFrom(walk ? state.currentLevel : null);
    setShowLevelAnnouncement(false);
    setShowAnimatedPrompt(false);
    dispatch({ type: 'RESET_GAME' });
  };

  // Update gameStatus to LEVEL_FAILED if needed (this would normally be in reducer)
  useEffect(() => {
    if (levelFailed && state.gameStatus === GameStatus.LEVEL_COMPLETE) {
      // The reducer doesn't set LEVEL_FAILED, so we handle pass/fail in the UI
      // This is intentional - LEVEL_COMPLETE handles both cases
    }
  }, [levelFailed, state.gameStatus]);

    return (
      <div className="h-full bg-paper-deep flex flex-col relative overflow-hidden">
      <div className="relative z-10 flex flex-col h-full overflow-hidden">
      {/* READY State: journey map */}
      {state.gameStatus === GameStatus.READY && state.gameMode === 'single-player' && (
        <div className="flex-1 min-h-0">
          <JourneyMap
            key={`${progress.level}-${walkFrom ?? ''}`}
            progress={progress}
            walkFrom={walkFrom}
            onPlay={level => {
              setWalkFrom(null);
              handleStartGame(level);
            }}
            onStartOver={handleStartOver}
            onMainMenu={onBackToMainMenu}
          />
        </div>
      )}

      {/* GUESSING and ROUND_COMPLETE States: Share the same map instance */}
      {(state.gameStatus === GameStatus.GUESSING || state.gameStatus === GameStatus.ROUND_COMPLETE) && (
        <>
          {/* Interactive Map - persists across both states to prevent reset */}
          <div className="flex-1 relative min-h-0">
            <InteractiveMap
              key={mapKey}
              onPinPlaced={handlePinPlaced}
              className="absolute inset-0 z-0"
              guessLocation={
                // Single-player: show user's guess during results
                state.gameMode === 'single-player' && state.gameStatus === GameStatus.ROUND_COMPLETE
                  ? state.userGuesses[state.userGuesses.length - 1]
                  // Multiplayer: don't pass guessLocation, let InteractiveMap handle it internally
                  : undefined
              }
              targetLocation={
                state.gameStatus === GameStatus.ROUND_COMPLETE && currentCity
                  ? state.gameMode === 'multiplayer'
                    ? // Multiplayer: the server only reveals the city's location with the round results
                      (state.currentCityLocation ?? undefined)
                    : { lat: currentCity.latitude, lng: currentCity.longitude }
                  : undefined
              }
              showLine={state.gameStatus === GameStatus.ROUND_COMPLETE}
              distance={
                state.gameMode === 'single-player' &&
                state.gameStatus === GameStatus.ROUND_COMPLETE &&
                state.currentDistance !== null
                  ? state.currentDistance
                  : undefined
              }
              playerGuesses={multiplayerGuesses}
              cityName={
                state.gameStatus === GameStatus.ROUND_COMPLETE && currentCity
                  ? currentCity.name
                  : undefined
              }
            />

            {/* Game Info Card - Only show in single-player mode */}
            {state.gameMode === 'single-player' && (
              <div className="absolute top-4 left-4 z-20" data-map-overlay="top">
                <GameInfoCard
                  level={state.currentLevel}
                  round={state.currentRound}
                  currentScore={0}
                  totalScore={state.totalScore}
                  requiredScore={getLevelThreshold(state.currentLevel)}
                />
                <MuteButton className="mt-2" />
              </div>
            )}

            {/* Main Menu Button - Always visible during gameplay */}
            {(state.gameStatus === GameStatus.GUESSING || state.gameStatus === GameStatus.ROUND_COMPLETE) && (
              <>
                {/* Desktop: Bottom-right button */}
                <div className="hidden sm:block fixed bottom-4 right-4 z-[60]">
                  <button
                    onClick={() => {
                      // Reset game state before going back to main menu
                      if (state.gameMode === 'multiplayer') {
                        leaveMultiplayerRoom();
                      } else {
                        // Reset single-player game state to READY
                        dispatch({ type: 'RESET_GAME' });
                      }
                      onBackToMainMenu?.();
                    }}
                    className="hud-card btn px-4 text-sm hover:bg-paper"
                    aria-label="Return to main menu"
                  >
                    Main Menu
                  </button>
                </div>
                {/* Mobile: Bottom-right menu icon - hidden behind the results card on narrow screens */}
                <div className={`sm:hidden fixed bottom-4 right-4 z-[60] ${state.gameStatus === GameStatus.ROUND_COMPLETE ? 'hidden' : ''}`}>
                  <button
                    onClick={() => {
                      // Reset game state before going back to main menu
                      if (state.gameMode === 'multiplayer') {
                        leaveMultiplayerRoom();
                      } else {
                        // Reset single-player game state to READY
                        dispatch({ type: 'RESET_GAME' });
                      }
                      onBackToMainMenu?.();
                    }}
                    className="hud-card btn min-h-[40px] px-3 py-2 text-xs"
                    aria-label="Return to main menu"
                  >
                    Menu
                  </button>
                </div>
              </>
            )}

            {/* Multiplayer Timer - Only show during GUESSING state */}
            {state.gameMode === 'multiplayer' &&
              state.gameStatus === GameStatus.GUESSING &&
              state.multiplayerGameState?.roundStartTime && (
                <MultiplayerTimer
                  serverStartTime={state.multiplayerGameState.roundStartTime}
                  timerDuration={state.multiplayerGameState.timerDuration}
                  onTimeUp={handleMultiplayerTimeUp}
                />
              )}

            {/* City Prompt - Show city name and country */}
            {currentCity && state.gameStatus === GameStatus.GUESSING && (
              showAnimatedPrompt ? (
                <CityPrompt
                  cityName={currentCity.name}
                  country={currentCity.country}
                  showInitialAnimation
                  onAnimationComplete={() => {
                    setShowAnimatedPrompt(false);
                    setAnimationCompleted(true);
                    // Start timer after animation completes - use current time so timer starts from full duration
                    if (pendingRoundStart) {
                      dispatch({
                        type: 'MULTIPLAYER_ROUND_START',
                        payload: {
                          roundNumber: pendingRoundStart.roundNumber,
                          startTime: Date.now(), // Start timer now, not from server time
                          timerDuration: pendingRoundStart.timerDuration,
                        },
                      });
                      setPendingRoundStart(null);
                    }
                  }}
                />
              ) : animationCompleted ? (
                <div className="absolute top-4 right-4 z-20">
                  <CityPrompt cityName={currentCity.name} country={currentCity.country} />
                </div>
              ) : null
            )}

            {/* Results overlay - Single-player (ROUND_COMPLETE only) */}
            {state.gameMode === 'single-player' &&
              state.gameStatus === GameStatus.ROUND_COMPLETE &&
              currentCity &&
              state.currentDistance !== null && (
                <RoundResults
                  distance={state.currentDistance}
                  score={(state.roundScores[state.roundScores.length - 1] || 0) - state.lastBonus}
                  bonus={state.lastBonus}
                  streak={state.streak}
                  cityName={currentCity.name}
                  country={currentCity.country}
                  onContinue={handleContinue}
                />
              )}

            {/* Multiplayer Round Results (ROUND_COMPLETE only) */}
            {state.gameMode === 'multiplayer' &&
              state.gameStatus === GameStatus.ROUND_COMPLETE &&
              state.multiplayerGameState?.roundResults &&
              currentCity && (
                <MultiplayerRoundResults
                  roundNumber={state.multiplayerGameState.currentRound}
                  totalRounds={state.multiplayerGameState.totalRounds}
                  results={state.multiplayerGameState.roundResults}
                  currentPlayerId={state.currentPlayer?.id || ''}
                  targetCityName={currentCity.name}
                  countdown={state.multiplayerGameState.autoAdvanceCountdown}
                  roundScore={state.multiplayerGameState.roundResults.find(r => r.playerId === state.currentPlayer?.id)?.score || 0}
                  totalScore={state.multiplayerGameState.standings.find(s => s.playerId === state.currentPlayer?.id)?.totalScore || 0}
                  roomCode={state.currentRoom?.code || ''}
                />
              )}

            {/* Confirm Button - Show during GUESSING state when pin is placed, or show waiting state after submit */}
            {state.gameStatus === GameStatus.GUESSING && (
              state.gameMode === 'multiplayer' && state.multiplayerGameState?.hasGuessed ? (
                <ConfirmButton
                  onConfirm={() => {}}
                  disabled={true}
                  isWaiting={true}
                />
              ) : currentGuess ? (
                <ConfirmButton
                  onConfirm={handleConfirmGuess}
                  disabled={!currentGuess}
                />
              ) : null
            )}
          </div>
        </>
      )}

      {/* LEVEL_COMPLETE State: Show level summary (single-player only) */}
      {state.gameMode === 'single-player' && state.gameStatus === GameStatus.LEVEL_COMPLETE && (
        <div className="flex-1 flex items-center justify-center p-4">
          <LevelComplete
            key={`${state.currentLevel}-${levelResult ? 'r' : 'p'}`}
            level={state.currentLevel}
            totalScore={state.totalScore}
            threshold={getLevelThreshold(state.currentLevel)}
            passed={levelPassed}
            stars={levelResult?.stars ?? 0}
            unlocked={levelResult?.unlocked ?? false}
            newBest={levelResult?.newBest ?? false}
            onNextLevel={() => backToJourney(levelResult?.unlocked ?? false)}
            onRetryLevel={handleRestartLevel}
            onJourneyMap={() => backToJourney(false)}
            onMainMenu={() => {
              // Reset single-player game state to READY
              dispatch({ type: 'RESET_GAME' });
              onBackToMainMenu?.();
            }}
          />
        </div>
      )}

      {/* GAME_COMPLETE State: Multiplayer final results */}
      {state.gameMode === 'multiplayer' &&
        state.gameStatus === GameStatus.GAME_COMPLETE &&
        state.multiplayerGameState?.winner && (
          <div className="flex-1 flex items-center justify-center p-4">
            <MultiplayerGameComplete
              finalStandings={state.multiplayerGameState?.finalStats || []}
              winner={state.multiplayerGameState.winner}
              currentPlayerId={state.currentPlayer?.id || ''}
              allPlayers={
                state.currentRoom?.players.map((p) => ({ id: p.id, name: p.name })) || []
              }
              rematchRequests={state.multiplayerGameState?.rematchRequests || new Set()}
              hasRequestedRematch={state.multiplayerGameState?.rematchRequests?.has(
                state.currentPlayer?.id || ''
              )}
              onRematch={() => {
                console.log('[Game] onRematch called', {
                  socket: !!socket,
                  socketId: socket?.id,
                  roomCode: state.currentRoom?.code,
                });
                socket?.emit('game:rematchRequest', {
                  roomCode: state.currentRoom?.code,
                });
              }}
              onLeaveRoom={() => {
                leaveMultiplayerRoom();
                if (onBackToLobby) {
                  onBackToLobby();
                }
              }}
              rematchCountdown={rematchCountdown}
            />
          </div>
        )}

      {/* Level Announcement Overlay (single-player only) - Don't show when level complete screen is visible */}
      {state.gameMode === 'single-player' &&
       showLevelAnnouncement &&
       state.gameStatus !== GameStatus.LEVEL_COMPLETE &&
       state.gameStatus !== GameStatus.READY && (
        <LevelAnnouncement
          level={state.currentLevel}
          round={state.currentRound}
          onComplete={() => {
            setShowLevelAnnouncement(false);
            setShowAnimatedPrompt(true);
            setAnimationCompleted(false); // Reset animation state
          }}
        />
      )}

      {/* Disconnected Player Modal */}
      <DisconnectedPlayerModal
        isOpen={showDisconnectedModal}
        playerName={disconnectedPlayerName}
        onClose={() => setShowDisconnectedModal(false)}
        onLeaveRoom={
          onBackToLobby
            ? () => {
                leaveMultiplayerRoom();
                onBackToLobby();
              }
            : undefined
        }
        remainingPlayersCount={state.currentRoom?.players.length || 1}
      />
      </div>
    </div>
  );
}

export default function Game(props: GameProps) {
  return <GameContent {...props} />;
}
