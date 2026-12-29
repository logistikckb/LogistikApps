import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import { 
  supabase, 
  isSupabaseConfigured,
  sharedBroadcastSupabase,
  isSharedBroadcastConfigured,
  sharedBroadcastUrl,
  saveSharedBroadcastCredentials,
  removeSharedBroadcastCredentials,
  testSharedBroadcastConnection,
  ConnectionTestResult
} from '../supabase';
import { BroadcastMessage, BroadcastCategory } from '../types';
import { 
  forceDeviceBroadcastAlert,
  stopTabAlert, 
  requestNotificationPermission, 
  getNotificationPermission,
  isNotificationSupported
} from '../utils/systemNotification';
import { initAudioUnlock } from '../utils/broadcastSound';

const generateUUID = (): string => {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {}
  return 'bc_' + Date.now() + '_' + Math.random().toString(36).substring(2, 9);
};

const SESSION_CLIENT_ID = generateUUID();

const STORAGE_KEY_BROADCAST_CACHE = 'ckb_logistic_broadcasts_cache';

// Cross-tab broadcast channel for instant multi-tab coordination
let crossTabChannel: BroadcastChannel | null = null;
try {
  if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
    crossTabChannel = new BroadcastChannel('ckb_intercom_tab_sync');
  }
} catch {
  // ignore
}

// Helper to normalize any broadcast row format from Supabase database table `broadcast` or `broadcasts`
function normalizeBroadcast(raw: any): BroadcastMessage {
  if (!raw || typeof raw !== 'object') {
    return {
      id: generateUUID(),
      sender_name: 'Pos Logistik',
      author_name: 'Pos Logistik',
      message: typeof raw === 'string' ? raw : '',
      content: typeof raw === 'string' ? raw : '',
      title: 'Pesan Siaran',
      category: 'info',
      priority: 'Normal',
      device_info: '',
      is_pinned: false,
      is_active: true,
      created_at: new Date().toISOString(),
    };
  }

  const messageText = String(raw.message || raw.content || raw.pesan || raw.title || raw.text || '').trim();
  const senderText = String(raw.sender_name || raw.author_name || raw.sender || raw.pengirim || raw.nama || 'Pos Logistik').trim();
  const category = (raw.category || raw.kategori || raw.tipe || 'info') as BroadcastCategory;
  
  let createdAt = raw.created_at || raw.timestamp || raw.tanggal;
  if (!createdAt || isNaN(new Date(createdAt).getTime())) {
    createdAt = new Date().toISOString();
  } else if (typeof createdAt !== 'string') {
    createdAt = new Date(createdAt).toISOString();
  }

  const deviceInfo = String(raw.device_info || raw.device || raw.author_role || '');
  const id = String(raw.id || raw.id_broadcast || raw._id || generateUUID());

  return {
    id,
    sender_name: senderText,
    author_name: senderText,
    message: messageText,
    content: messageText,
    title: raw.title || (messageText.length > 40 ? messageText.slice(0, 40) + '...' : messageText),
    category,
    priority: raw.priority || 'Normal',
    device_info: deviceInfo,
    is_pinned: !!raw.is_pinned,
    is_active: raw.is_active !== undefined ? !!raw.is_active : true,
    created_at: createdAt,
  };
}

interface BroadcastContextType {
  messages: BroadcastMessage[];
  loading: boolean;
  incomingBroadcast: BroadcastMessage | null;
  soundEnabled: boolean;
  notificationPermission: NotificationPermission;
  isNotificationSupported: boolean;
  isBridgeActive: boolean;
  bridgeUrl: string;
  testBridge: () => Promise<ConnectionTestResult>;
  saveBridgeCredentials: (url: string, key: string) => void;
  removeBridgeCredentials: () => void;
  requestNotificationPermission: () => Promise<NotificationPermission>;
  sendBroadcast: (data: {
    sender_name: string;
    message: string;
    category?: BroadcastCategory;
    device_info?: string;
  }) => Promise<BroadcastMessage>;
  deleteMessage: (id: string) => Promise<void>;
  clearAllMessages: () => Promise<void>;
  dismissIncomingBroadcast: () => void;
  toggleSound: () => void;
  refetch: () => Promise<void>;
}

const BroadcastContext = createContext<BroadcastContextType | undefined>(undefined);

export function BroadcastProvider({ children }: { children: React.ReactNode }) {
  const [messages, setMessages] = useState<BroadcastMessage[]>(() => {
    try {
      const cached = localStorage.getItem(STORAGE_KEY_BROADCAST_CACHE);
      if (cached) {
        return JSON.parse(cached).map(normalizeBroadcast);
      }
    } catch {
      // ignore
    }
    return [];
  });

  const [loading, setLoading] = useState<boolean>(true);
  const [incomingBroadcast, setIncomingBroadcast] = useState<BroadcastMessage | null>(null);
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission>(() => getNotificationPermission());
  const [soundEnabled, setSoundEnabled] = useState<boolean>(() => {
    const saved = localStorage.getItem('broadcast_sound_enabled');
    return saved !== null ? saved === 'true' : true;
  });

  const soundEnabledRef = useRef(soundEnabled);
  const activeChannelRef = useRef<any>(null);
  const sharedActiveChannelRef = useRef<any>(null);
  const processedMessageIdsRef = useRef<Set<string>>(new Set());
  const sentMessageFingerprintsRef = useRef<Map<string, number>>(new Map());

  useEffect(() => {
    initAudioUnlock();
  }, []);

  useEffect(() => {
    soundEnabledRef.current = soundEnabled;
    localStorage.setItem('broadcast_sound_enabled', String(soundEnabled));
  }, [soundEnabled]);

  // Persist cache to localStorage
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY_BROADCAST_CACHE, JSON.stringify(messages.slice(0, 50)));
    } catch {
      // ignore
    }
  }, [messages]);

  const requestSysPermission = useCallback(async () => {
    const res = await requestNotificationPermission();
    setNotificationPermission(res);
    return res;
  }, []);

  // Helper to trigger full multi-layer notification alert for any new incoming broadcast
  const handleIncomingAlert = useCallback((item: BroadcastMessage, fromSessionId?: string) => {
    if (!item || !item.id) return;
    
    // Avoid double alerting for the same message ID within session
    if (processedMessageIdsRef.current.has(item.id)) return;
    processedMessageIdsRef.current.add(item.id);

    // If sent by this same exact tab, skip sound/popup to avoid self-echo, but sync state
    if (fromSessionId === SESSION_CLIENT_ID) return;

    // Check recent sent fingerprints (within last 12s) to prevent self-echo if DB generated new ID
    const msgText = item.message || item.content || '';
    const fp = `${item.sender_name || ''}:::${msgText}`;
    const sentTime = sentMessageFingerprintsRef.current.get(fp);
    if (sentTime && Date.now() - sentTime < 12000) {
      return;
    }

    // Trigger on-screen floating envelope animation, vibration, audio, and OS notification
    setIncomingBroadcast(item);
    forceDeviceBroadcastAlert(item, soundEnabledRef.current, () => {
      setIncomingBroadcast(item);
    });

    // Notify other tabs via Cross-Tab BroadcastChannel
    try {
      if (crossTabChannel) {
        crossTabChannel.postMessage({ type: 'INCOMING_BROADCAST', payload: item, sessionId: SESSION_CLIENT_ID });
      }
    } catch {
      // ignore
    }
  }, []);

  const missingTablesRef = useRef<WeakMap<any, Set<string>>>(new WeakMap());
  const deletedIdsRef = useRef<Map<string, number>>(new Map());
  const inFlightSendIdsRef = useRef<Set<string>>(new Set());

  const BROADCAST_TABLES = ['broadcast', 'broadcasts', 'broadcast_messages'] as const;

  const BROADCAST_SELECT_MAP: Record<string, string> = {
    broadcast: 'id, sender_name, author_name, message, content, title, category, priority, device_info, is_pinned, is_active, created_at',
    broadcasts: 'id, title, content, category, priority, author_name, author_role, is_pinned, is_active, created_at',
    broadcast_messages: 'id, sender_name, message, category, device_info, created_at'
  };

  const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const isMissingTableError = (error: any): boolean => {
    if (!error) return false;
    const msg = String(error.message || '').toLowerCase();
    const code = String(error.code || '').toUpperCase();
    return (
      code === '42P01' ||
      code === 'PGRST205' ||
      msg.includes('could not find the table') ||
      msg.includes('does not exist')
    );
  };

  const isInvalidUuidError = (error: any): boolean => {
    if (!error) return false;
    const msg = String(error.message || '').toLowerCase();
    const code = String(error.code || '').toUpperCase();
    return code === '22P02' || msg.includes('invalid input syntax for type uuid');
  };

  const markTableMissing = (client: any, tbl: string) => {
    let set = missingTablesRef.current.get(client);
    if (!set) {
      set = new Set();
      missingTablesRef.current.set(client, set);
    }
    set.add(tbl);
  };

  const isTableMissing = (client: any, tbl: string): boolean => {
    return Boolean(missingTablesRef.current.get(client)?.has(tbl));
  };

  const isRecentlyDeleted = (id: string): boolean => {
    const deletedAt = deletedIdsRef.current.get(id);
    if (!deletedAt) return false;
    if (Date.now() - deletedAt > 30000) {
      deletedIdsRef.current.delete(id);
      return false;
    }
    return true;
  };

  // Cross-tab listener
  useEffect(() => {
    if (!crossTabChannel) return;
    const handleTabMessage = (event: MessageEvent) => {
      if (!event.data) return;
      if (event.data.type === 'INCOMING_BROADCAST') {
        const item = normalizeBroadcast(event.data.payload);
        if (isRecentlyDeleted(item.id)) return;
        setMessages(prev => {
          if (prev.some(m => m.id === item.id)) return prev;
          return [item, ...prev];
        });
        if (event.data.sessionId !== SESSION_CLIENT_ID) {
          setIncomingBroadcast(item);
        }
      } else if (event.data.type === 'DELETE_BROADCAST' && event.data.id) {
        const targetId = String(event.data.id);
        deletedIdsRef.current.set(targetId, Date.now());
        setMessages(prev => prev.filter(m => m.id !== targetId));
        setIncomingBroadcast(prev => (prev?.id === targetId ? null : prev));
      } else if (event.data.type === 'CLEAR_BROADCASTS') {
        setMessages([]);
        setIncomingBroadcast(null);
      }
    };
    crossTabChannel.addEventListener('message', handleTabMessage);
    return () => {
      crossTabChannel?.removeEventListener('message', handleTabMessage);
    };
  }, []);

  // Helper to fetch broadcasts from all existing broadcast tables on a specific Supabase client
  const fetchFromClient = async (client: any): Promise<{ items: BroadcastMessage[]; hadSuccess: boolean }> => {
    if (!client) return { items: [], hadSuccess: false };
    let hadSuccess = false;
    const items: BroadcastMessage[] = [];

    const tasks = BROADCAST_TABLES.map(async (tbl) => {
      if (isTableMissing(client, tbl)) return;
      try {
        const cols = BROADCAST_SELECT_MAP[tbl] || BROADCAST_SELECT_MAP.broadcast;
        const { data, error } = await client
          .from(tbl)
          .select(cols)
          .order('created_at', { ascending: false })
          .limit(50);

        if (error) {
          if (isMissingTableError(error)) {
            markTableMissing(client, tbl);
          }
          return;
        }

        hadSuccess = true;
        if (Array.isArray(data)) {
          data.forEach((row: any) => {
            items.push(normalizeBroadcast(row));
          });
        }
      } catch (e) {
        console.warn(`Fetch broadcast error on table ${tbl}:`, e);
      }
    });

    await Promise.all(tasks);
    return { items, hadSuccess };
  };

  // Track app start timestamp so polling only alerts for items created after load
  const sessionStartTimeRef = useRef<number>(Date.now());
  const initialFetchDoneRef = useRef<boolean>(false);

  // Fetch messages from primary Supabase and shared bridge Supabase (merging & deduplicating)
  const fetchMessages = useCallback(async () => {
    if (!isSupabaseConfigured && !isSharedBroadcastConfigured) {
      setLoading(false);
      return;
    }

    try {
      const fetchTasks: Array<Promise<{ items: BroadcastMessage[]; hadSuccess: boolean }>> = [];
      if (isSupabaseConfigured) {
        fetchTasks.push(fetchFromClient(supabase));
      }
      if (isSharedBroadcastConfigured && sharedBroadcastSupabase) {
        fetchTasks.push(fetchFromClient(sharedBroadcastSupabase));
      }

      const results = await Promise.all(fetchTasks);
      const anySuccess = results.some(r => r.hadSuccess);
      const combined = results.flatMap(r => r.items);

      if (!anySuccess && combined.length === 0) {
        initialFetchDoneRef.current = true;
        return;
      }

      // Deduplicate by ID and exclude recently deleted items still settling
      const map = new Map<string, BroadcastMessage>();
      combined.forEach(m => {
        if (!isRecentlyDeleted(m.id) && !map.has(m.id)) {
          map.set(m.id, m);
        }
      });

      // Preserve optimistic messages whose DB insert is still in-flight
      setMessages(prev => {
        prev.forEach(m => {
          if (inFlightSendIdsRef.current.has(m.id) && !isRecentlyDeleted(m.id) && !map.has(m.id)) {
            map.set(m.id, m);
          }
        });

        const sorted = Array.from(map.values()).sort((a, b) => {
          const timeA = a.created_at ? new Date(a.created_at).getTime() : 0;
          const timeB = b.created_at ? new Date(b.created_at).getTime() : 0;
          return (isNaN(timeB) ? 0 : timeB) - (isNaN(timeA) ? 0 : timeA);
        });

        // Check if there are brand new incoming messages (during background polling)
        if (initialFetchDoneRef.current) {
          sorted.forEach(item => {
            if (!processedMessageIdsRef.current.has(item.id)) {
              const itemTime = item.created_at ? new Date(item.created_at).getTime() : 0;
              // Only alert if the message was sent around or after this session started
              if (!isNaN(itemTime) && itemTime >= sessionStartTimeRef.current - 10000) {
                handleIncomingAlert(item);
              }
            }
          });
        }

        sorted.forEach(m => processedMessageIdsRef.current.add(m.id));
        return sorted;
      });

      initialFetchDoneRef.current = true;
    } catch (e) {
      console.error('Error fetching broadcast messages from database:', e);
    } finally {
      setLoading(false);
    }
  }, [handleIncomingAlert]);

  // Listen to both Supabase Broadcast WebSocket Channels & Postgres Realtime DB tables
  useEffect(() => {
    fetchMessages();

    const handleRealtimeInsert = (raw: any) => {
      if (!raw) return;
      const newItem = normalizeBroadcast(raw);
      if (isRecentlyDeleted(newItem.id)) return;
      setMessages(prev => (prev.some(m => m.id === newItem.id) ? prev : [newItem, ...prev]));
      handleIncomingAlert(newItem);
    };

    const handleRealtimeDelete = (payload: any) => {
      if (payload.old && payload.old.id) {
        const targetId = String(payload.old.id);
        deletedIdsRef.current.set(targetId, Date.now());
        setMessages(prev => prev.filter(m => m.id !== targetId));
        setIncomingBroadcast(prev => (prev?.id === targetId ? null : prev));
      } else {
        fetchMessages();
      }
    };

    // 1. Primary Supabase Channel
    let primaryChannel: any = null;
    if (isSupabaseConfigured) {
      try {
        const existingChannels = (supabase as any).getChannels ? (supabase as any).getChannels() : [];
        const match = existingChannels.find((c: any) => c.topic === 'realtime:broadcast_intercom_room');
        if (match) supabase.removeChannel(match);
      } catch (e) {
        console.warn('Primary channel cleanup warning:', e);
      }

      primaryChannel = supabase.channel('broadcast_intercom_room');
      activeChannelRef.current = primaryChannel;

      primaryChannel
        .on('broadcast', { event: 'new_broadcast' }, (payload: any) => {
          const rawItem = payload.payload;
          if (!rawItem) return;
          const item = normalizeBroadcast(rawItem);
          if (isRecentlyDeleted(item.id)) return;
          setMessages(prev => (prev.some(m => m.id === item.id) ? prev : [item, ...prev]));
          handleIncomingAlert(item, rawItem.sessionId);
        })
        .on('broadcast', { event: 'delete_broadcast' }, (payload: any) => {
          const targetId = payload.payload?.id ? String(payload.payload.id) : '';
          if (!targetId) return;
          deletedIdsRef.current.set(targetId, Date.now());
          setMessages(prev => prev.filter(m => m.id !== targetId));
          setIncomingBroadcast(prev => (prev?.id === targetId ? null : prev));
        })
        .on('broadcast', { event: 'clear_broadcasts' }, () => {
          setMessages([]);
          setIncomingBroadcast(null);
        })
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'broadcast' }, (payload: any) => handleRealtimeInsert(payload.new))
        .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'broadcast' }, handleRealtimeDelete)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'broadcasts' }, (payload: any) => handleRealtimeInsert(payload.new))
        .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'broadcasts' }, handleRealtimeDelete)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'broadcast_messages' }, (payload: any) => handleRealtimeInsert(payload.new))
        .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'broadcast_messages' }, handleRealtimeDelete)
        .subscribe();
    }

    // 2. Secondary / Shared Supabase Channel (Bridge to 2nd App)
    let sharedChannel: any = null;
    if (isSharedBroadcastConfigured && sharedBroadcastSupabase) {
      try {
        const existingChannels = (sharedBroadcastSupabase as any).getChannels ? (sharedBroadcastSupabase as any).getChannels() : [];
        const match = existingChannels.find((c: any) => c.topic === 'realtime:broadcast_intercom_room');
        if (match) sharedBroadcastSupabase.removeChannel(match);
      } catch (e) {
        console.warn('Shared channel cleanup warning:', e);
      }

      sharedChannel = sharedBroadcastSupabase.channel('broadcast_intercom_room');
      sharedActiveChannelRef.current = sharedChannel;

      sharedChannel
        .on('broadcast', { event: 'new_broadcast' }, (payload: any) => {
          const rawItem = payload.payload;
          if (!rawItem) return;
          const item = normalizeBroadcast(rawItem);
          if (isRecentlyDeleted(item.id)) return;
          setMessages(prev => (prev.some(m => m.id === item.id) ? prev : [item, ...prev]));
          handleIncomingAlert(item, rawItem.sessionId);
        })
        .on('broadcast', { event: 'delete_broadcast' }, (payload: any) => {
          const targetId = payload.payload?.id ? String(payload.payload.id) : '';
          if (!targetId) return;
          deletedIdsRef.current.set(targetId, Date.now());
          setMessages(prev => prev.filter(m => m.id !== targetId));
          setIncomingBroadcast(prev => (prev?.id === targetId ? null : prev));
        })
        .on('broadcast', { event: 'clear_broadcasts' }, () => {
          setMessages([]);
          setIncomingBroadcast(null);
        })
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'broadcast' }, (payload: any) => handleRealtimeInsert(payload.new))
        .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'broadcast' }, handleRealtimeDelete)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'broadcasts' }, (payload: any) => handleRealtimeInsert(payload.new))
        .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'broadcasts' }, handleRealtimeDelete)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'broadcast_messages' }, (payload: any) => handleRealtimeInsert(payload.new))
        .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'broadcast_messages' }, handleRealtimeDelete)
        .subscribe();
    }

    // 3. Lightweight Fallback Polling (only when visible, every 20s since WebSocket Realtime is primary)
    const pollInterval = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        fetchMessages();
      }
    }, 20000);

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        fetchMessages();
      }
    };
    const onOnline = () => {
      fetchMessages();
    };

    window.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onOnline);
    window.addEventListener('online', onOnline);

    return () => {
      clearInterval(pollInterval);
      window.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onOnline);
      window.removeEventListener('online', onOnline);

      if (primaryChannel) {
        try { supabase.removeChannel(primaryChannel); } catch {}
        activeChannelRef.current = null;
      }
      if (sharedChannel && sharedBroadcastSupabase) {
        try { sharedBroadcastSupabase.removeChannel(sharedChannel); } catch {}
        sharedActiveChannelRef.current = null;
      }
    };
  }, [fetchMessages, handleIncomingAlert]);

  // Helper to insert a broadcast into any Supabase client table
  const insertToDatabase = async (client: any, item: BroadcastMessage) => {
    if (!client) return;
    try {
      const payloadData = {
        id: item.id,
        message: item.message,
        content: item.message,
        sender_name: item.sender_name,
        author_name: item.sender_name,
        title: item.title,
        category: item.category,
        priority: item.priority || 'Normal',
        device_info: item.device_info,
        is_active: true,
        created_at: item.created_at
      };

      let { error } = await client.from('broadcast').insert([payloadData]);
      if (error) {
        const minimal = await client.from('broadcast').insert([{
          id: item.id,
          message: item.message,
          sender_name: item.sender_name,
          category: item.category,
          created_at: item.created_at
        }]);

        if (minimal.error) {
          const fallback = await client.from('broadcasts').insert([{
            id: item.id,
            title: item.title,
            content: item.message,
            category: item.category,
            priority: item.priority || 'Normal',
            author_name: item.sender_name,
            created_at: item.created_at
          }]);

          if (fallback.error) {
            await client.from('broadcast_messages').insert([{
              id: item.id,
              sender_name: item.sender_name,
              message: item.message,
              category: item.category,
              device_info: item.device_info,
              created_at: item.created_at
            }]);
          }
        }
      }
    } catch (e) {
      console.warn('Database broadcast insert notice:', e);
    }
  };

  const sendBroadcast = async (data: {
    sender_name: string;
    message: string;
    category?: BroadcastCategory;
    device_info?: string;
  }) => {
    const tempId = generateUUID();
    const category: BroadcastCategory = data.category || 'info';
    const createdAt = new Date().toISOString();
    const cleanSender = data.sender_name.trim() || 'Pos Logistik';
    const cleanMessage = data.message.trim();

    const broadcastItem: BroadcastMessage & { sessionId: string } = {
      id: tempId,
      sender_name: cleanSender,
      author_name: cleanSender,
      message: cleanMessage,
      content: cleanMessage,
      title: cleanMessage.length > 50 ? cleanMessage.substring(0, 47) + '...' : cleanMessage,
      category,
      priority: 'Normal',
      device_info: data.device_info || (typeof navigator !== 'undefined' && navigator.userAgent.includes('Mobile') ? 'HP' : 'PC'),
      is_active: true,
      is_pinned: false,
      created_at: createdAt,
      sessionId: SESSION_CLIENT_ID
    };

    processedMessageIdsRef.current.add(tempId);
    sentMessageFingerprintsRef.current.set(`${cleanSender}:::${cleanMessage}`, Date.now());
    inFlightSendIdsRef.current.add(tempId);

    // 1. Optimistic local update
    setMessages(prev => [broadcastItem, ...prev.filter(m => m.id !== tempId)]);

    // 2. Broadcast immediately over websocket channels for zero-lag peer reception across both applications
    const broadcastPayload = {
      type: 'broadcast',
      event: 'new_broadcast',
      payload: broadcastItem
    };

    if (activeChannelRef.current) {
      activeChannelRef.current.send(broadcastPayload).catch((e: any) => console.warn('Primary WS broadcast send error:', e));
    }
    if (sharedActiveChannelRef.current) {
      sharedActiveChannelRef.current.send(broadcastPayload).catch((e: any) => console.warn('Shared WS broadcast send error:', e));
    }

    // 3. Concurrently persist to both Supabase Databases (Primary + Shared Bridge)
    const dbTasks = [];
    if (isSupabaseConfigured) {
      dbTasks.push(insertToDatabase(supabase, broadcastItem));
    }
    if (isSharedBroadcastConfigured && sharedBroadcastSupabase) {
      dbTasks.push(insertToDatabase(sharedBroadcastSupabase, broadcastItem));
    }

    try {
      await Promise.allSettled(dbTasks);
    } finally {
      inFlightSendIdsRef.current.delete(tempId);
    }

    return broadcastItem;
  };

  const deleteFromClient = async (client: any, id: string): Promise<string[]> => {
    if (!client) return [];
    const errors: string[] = [];
    const isUuid = UUID_REGEX.test(id);

    await Promise.all(
      BROADCAST_TABLES.map(async (tbl) => {
        if (isTableMissing(client, tbl)) return;
        // broadcast_messages uses UUID primary key; skip if ID is not a valid UUID
        if (tbl === 'broadcast_messages' && !isUuid) return;

        try {
          const { error } = await client.from(tbl).delete().eq('id', id);
          if (error) {
            if (isMissingTableError(error)) {
              markTableMissing(client, tbl);
              return;
            }
            if (isInvalidUuidError(error)) {
              return;
            }
            errors.push(`${tbl}: ${error.message}`);
          }
        } catch (err: any) {
          errors.push(`${tbl}: ${err?.message || 'Gagal menghapus'}`);
        }
      })
    );

    return errors;
  };

  const deleteMessage = async (id: string) => {
    const cleanId = String(id || '').trim();
    if (!cleanId) return;

    deletedIdsRef.current.set(cleanId, Date.now());
    setMessages(prev => prev.filter(m => m.id !== cleanId));
    setIncomingBroadcast(prev => (prev?.id === cleanId ? null : prev));

    try {
      if (crossTabChannel) {
        crossTabChannel.postMessage({ type: 'DELETE_BROADCAST', id: cleanId, sessionId: SESSION_CLIENT_ID });
      }
    } catch {}

    const wsDeletePayload = {
      type: 'broadcast',
      event: 'delete_broadcast',
      payload: { id: cleanId, sessionId: SESSION_CLIENT_ID }
    };
    if (activeChannelRef.current) {
      activeChannelRef.current.send(wsDeletePayload).catch(() => {});
    }
    if (sharedActiveChannelRef.current) {
      sharedActiveChannelRef.current.send(wsDeletePayload).catch(() => {});
    }

    const tasks: Array<Promise<string[]>> = [];
    if (isSupabaseConfigured) tasks.push(deleteFromClient(supabase, cleanId));
    if (isSharedBroadcastConfigured && sharedBroadcastSupabase) tasks.push(deleteFromClient(sharedBroadcastSupabase, cleanId));

    const results = await Promise.all(tasks);
    const allErrors = results.flat();
    if (allErrors.length > 0) {
      await fetchMessages();
      throw new Error(allErrors[0]);
    }
  };

  const clearAllFromClient = async (client: any): Promise<string[]> => {
    if (!client) return [];
    const errors: string[] = [];

    await Promise.all(
      BROADCAST_TABLES.map(async (tbl) => {
        if (isTableMissing(client, tbl)) return;
        try {
          // .not('id', 'is', null) works on both TEXT and UUID primary key columns
          const { error } = await client.from(tbl).delete().not('id', 'is', null);
          if (error) {
            if (isMissingTableError(error)) {
              markTableMissing(client, tbl);
              return;
            }
            errors.push(`${tbl}: ${error.message}`);
          }
        } catch (err: any) {
          errors.push(`${tbl}: ${err?.message || 'Gagal mengosongkan'}`);
        }
      })
    );

    return errors;
  };

  const clearAllMessages = async () => {
    setMessages(prev => {
      prev.forEach(m => deletedIdsRef.current.set(m.id, Date.now()));
      return [];
    });
    setIncomingBroadcast(null);

    try {
      localStorage.removeItem(STORAGE_KEY_BROADCAST_CACHE);
    } catch {
      // ignore
    }

    try {
      if (crossTabChannel) {
        crossTabChannel.postMessage({ type: 'CLEAR_BROADCASTS', sessionId: SESSION_CLIENT_ID });
      }
    } catch {}

    const wsClearPayload = {
      type: 'broadcast',
      event: 'clear_broadcasts',
      payload: { sessionId: SESSION_CLIENT_ID }
    };
    if (activeChannelRef.current) {
      activeChannelRef.current.send(wsClearPayload).catch(() => {});
    }
    if (sharedActiveChannelRef.current) {
      sharedActiveChannelRef.current.send(wsClearPayload).catch(() => {});
    }

    const tasks: Array<Promise<string[]>> = [];
    if (isSupabaseConfigured) tasks.push(clearAllFromClient(supabase));
    if (isSharedBroadcastConfigured && sharedBroadcastSupabase) tasks.push(clearAllFromClient(sharedBroadcastSupabase));

    const results = await Promise.all(tasks);
    const allErrors = results.flat();
    if (allErrors.length > 0) {
      await fetchMessages();
      throw new Error(allErrors[0]);
    }
  };

  const dismissIncomingBroadcast = useCallback(() => {
    setIncomingBroadcast(null);
    stopTabAlert();
  }, []);

  const toggleSound = useCallback(() => {
    setSoundEnabled(prev => !prev);
  }, []);

  return (
    <BroadcastContext.Provider
      value={{
        messages,
        loading,
        incomingBroadcast,
        soundEnabled,
        notificationPermission,
        isNotificationSupported: isNotificationSupported(),
        isBridgeActive: isSharedBroadcastConfigured,
        bridgeUrl: sharedBroadcastUrl,
        testBridge: testSharedBroadcastConnection,
        saveBridgeCredentials: saveSharedBroadcastCredentials,
        removeBridgeCredentials: removeSharedBroadcastCredentials,
        requestNotificationPermission: requestSysPermission,
        sendBroadcast,
        deleteMessage,
        clearAllMessages,
        dismissIncomingBroadcast,
        toggleSound,
        refetch: fetchMessages,
      }}
    >
      {children}
    </BroadcastContext.Provider>
  );
}

export function useBroadcast() {
  const context = useContext(BroadcastContext);
  if (!context) {
    throw new Error('useBroadcast must be used within a BroadcastProvider');
  }
  return context;
}


