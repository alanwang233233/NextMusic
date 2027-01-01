package cn.nextmusic.app.media;

import android.annotation.SuppressLint;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import android.media.AudioAttributes;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;
import cn.nextmusic.app.MainActivity;
import cn.nextmusic.app.R;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * 媒体播放前台服务：持有 MediaSession、MediaStyle 通知与播放期 WakeLock。
 *
 * <p>播放控制的主逻辑仍在渲染层（WebView/JS），原生只负责：
 * 把通知按钮与 MediaSession 回调转成 mediaCommand 事件发给 JS；
 * 把 SessionStateStore 的快照渲染为通知、MediaSession PlaybackState 与元数据。
 */
public class PlaybackService extends Service {

    private static final String TAG = "NextMusicPlayback";
    private static final String CHANNEL_ID = "nextmusic_playback";
    private static final int NOTIFICATION_ID = 1001;
    private static final int MAX_ARTWORK_CACHE = 8;
    private static final int ARTWORK_MAX_SIZE = 512;
    private static final String WAKE_LOCK_TAG = "NextMusic:playback";

    private static final int REQUEST_CONTENT = 0;
    private static final int REQUEST_PREV = 1;
    private static final int REQUEST_PAUSE = 2;
    private static final int REQUEST_PLAY = 3;
    private static final int REQUEST_NEXT = 4;
    private static final int REQUEST_STOP = 5;

    /** 仅主线程读写，requestUpdate/requestStop 经主线程 Handler 访问。 */
    private static volatile PlaybackService activeInstance;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private NotificationManager notificationManager;
    private MediaSession mediaSession;
    private PowerManager.WakeLock wakeLock;
    private ExecutorService artworkExecutor;

    private final Map<String, Bitmap> artworkCache = Collections.synchronizedMap(
            new LinkedHashMap<String, Bitmap>(16, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, Bitmap> eldest) {
                    return size() > MAX_ARTWORK_CACHE;
                }
            });

    private volatile boolean destroyed = false;
    private boolean foregroundStarted = false;
    private String lastNotificationSignature = null;
    private String lastRenderedArtworkUrl = null;
    private String lastMetadataKey = null;
    private String pendingArtworkUrl = null;
    private String failedArtworkUrl = null;

    /** 请求服务按最新 SessionStateStore 快照刷新（主线程执行）。 */
    public static void requestUpdate(Context context) {
        if (context == null) {
            return;
        }
        Context appContext = context.getApplicationContext();
        if (appContext == null) {
            appContext = context;
        }
        final PlaybackService instance = activeInstance;
        if (instance != null) {
            final Context targetContext = appContext;
            instance.mainHandler.post(() -> {
                if (instance.destroyed) {
                    startServiceWithSync(targetContext);
                } else {
                    instance.refreshFromState();
                }
            });
            return;
        }
        startServiceWithSync(appContext);
    }

    /** 请求停止前台服务；服务仍在运行时直接走其停止流程。 */
    public static void requestStop(Context context) {
        if (context == null) {
            return;
        }
        Context appContext = context.getApplicationContext();
        if (appContext == null) {
            appContext = context;
        }
        final PlaybackService instance = activeInstance;
        if (instance != null) {
            instance.runOnMain(instance::teardownAndStop);
            return;
        }
        try {
            appContext.stopService(new Intent(appContext, PlaybackService.class));
        } catch (Exception e) {
            Log.w(TAG, "停止播放服务失败", e);
        }
    }

    private static void startServiceWithSync(Context appContext) {
        try {
            Intent intent = new Intent(appContext, PlaybackService.class).setAction(PlaybackCommands.ACTION_SYNC);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                appContext.startForegroundService(intent);
            } else {
                appContext.startService(intent);
            }
        } catch (Exception e) {
            Log.w(TAG, "启动播放服务失败", e);
        }
    }

    private void runOnMain(Runnable action) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            action.run();
        } else {
            mainHandler.post(action);
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        activeInstance = this;
        destroyed = false;
        foregroundStarted = false;
        lastNotificationSignature = null;
        lastRenderedArtworkUrl = null;
        lastMetadataKey = null;
        pendingArtworkUrl = null;
        failedArtworkUrl = null;

        notificationManager = getSystemService(NotificationManager.class);
        createNotificationChannel();
        setupMediaSession();

        PowerManager powerManager = getSystemService(PowerManager.class);
        if (powerManager != null) {
            wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, WAKE_LOCK_TAG);
            wakeLock.setReferenceCounted(false);
        }

        artworkExecutor = Executors.newSingleThreadExecutor();
    }

    private void createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || notificationManager == null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                getString(R.string.media_playback_channel_name),
                NotificationManager.IMPORTANCE_LOW);
        channel.setDescription("后台播放控制");
        channel.setShowBadge(false);
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.enableLights(false);
        channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        notificationManager.createNotificationChannel(channel);
    }

    private void setupMediaSession() {
        mediaSession = new MediaSession(this, "NextMusic");
        mediaSession.setCallback(new MediaSession.Callback() {
            @Override
            public void onPlay() {
                emitMediaCommand(PlaybackCommands.CMD_PLAY, null);
            }

            @Override
            public void onPause() {
                emitMediaCommand(PlaybackCommands.CMD_PAUSE, null);
            }

            @Override
            public void onSkipToNext() {
                emitMediaCommand(PlaybackCommands.CMD_NEXT, null);
            }

            @Override
            public void onSkipToPrevious() {
                emitMediaCommand(PlaybackCommands.CMD_PREV, null);
            }

            @Override
            public void onSeekTo(long pos) {
                emitMediaCommand(PlaybackCommands.CMD_SEEK, pos);
            }

            @Override
            public void onRewind() {
                emitMediaCommand(PlaybackCommands.CMD_SEEKBACKWARD, null);
            }

            @Override
            public void onFastForward() {
                emitMediaCommand(PlaybackCommands.CMD_SEEKFORWARD, null);
            }

            @Override
            public void onStop() {
                emitMediaCommand(PlaybackCommands.CMD_STOP, null);
                runOnMain(PlaybackService.this::teardownAndStop);
            }
        });
        AudioAttributes audioAttributes = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_MEDIA)
                .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                .build();
        mediaSession.setPlaybackToLocal(audioAttributes);
        mediaSession.setSessionActivity(contentPendingIntent());
        mediaSession.setActive(true);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (destroyed) {
            // 停止流程尚未走完时被新的启动请求复活：重新接管实例引用。
            destroyed = false;
            activeInstance = this;
        }
        if (!ensureForeground()) {
            stopSelf();
            return START_NOT_STICKY;
        }

        String action = intent == null ? null : intent.getAction();
        if (PlaybackCommands.ACTION_STOP.equals(action)) {
            emitMediaCommand(PlaybackCommands.CMD_STOP, null);
            teardownAndStop();
            return START_NOT_STICKY;
        }
        if (action != null) {
            String command = PlaybackCommands.commandForNotificationAction(action);
            if (command != null) {
                emitMediaCommand(command, null);
            }
        }
        refreshFromState();
        return START_NOT_STICKY;
    }

    /** 首次进入前台；保证 5 秒窗口内调用 startForeground。 */
    private boolean ensureForeground() {
        if (foregroundStarted) {
            return true;
        }
        SessionStateStore.Data state = SessionStateStore.snapshot();
        Bitmap artwork = lookupArtwork(state.artworkUrl);
        Notification notification = buildNotification(state, artwork);
        if (!enterForeground(notification)) {
            return false;
        }
        lastNotificationSignature = SessionStateStore.notificationSignature(state);
        lastRenderedArtworkUrl = artwork != null ? state.artworkUrl : "";
        return true;
    }

    private boolean enterForeground(Notification notification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
            } else {
                startForeground(NOTIFICATION_ID, notification);
            }
            foregroundStarted = true;
            return true;
        } catch (Exception e) {
            Log.w(TAG, "进入前台服务失败", e);
            foregroundStarted = false;
            return false;
        }
    }

    private void refreshFromState() {
        if (destroyed || mediaSession == null) {
            return;
        }
        SessionStateStore.Data state = SessionStateStore.snapshot();
        if (state.songId <= 0) {
            teardownAndStop();
            return;
        }

        if (!mediaSession.isActive()) {
            mediaSession.setActive(true);
        }
        updatePlaybackState(state);
        updateWakeLock(state.playing || state.loading);

        Bitmap artwork = lookupArtwork(state.artworkUrl);
        updateMetadata(state, artwork);

        String signature = SessionStateStore.notificationSignature(state);
        String artworkKey = artwork != null ? state.artworkUrl : "";
        boolean needsRebuild = !signature.equals(lastNotificationSignature) || !artworkKey.equals(lastRenderedArtworkUrl);
        if (needsRebuild) {
            Notification notification = buildNotification(state, artwork);
            if (!foregroundStarted) {
                if (!enterForeground(notification)) {
                    teardownAndStop();
                    return;
                }
            } else if (notificationManager != null) {
                notificationManager.notify(NOTIFICATION_ID, notification);
            }
            lastNotificationSignature = signature;
            lastRenderedArtworkUrl = artworkKey;
        }

        ensureArtwork(state);
    }

    private void updatePlaybackState(SessionStateStore.Data state) {
        int playbackState;
        if (state.loading) {
            playbackState = PlaybackState.STATE_BUFFERING;
        } else if (state.playing) {
            playbackState = PlaybackState.STATE_PLAYING;
        } else {
            playbackState = PlaybackState.STATE_PAUSED;
        }
        long actions =
                PlaybackState.ACTION_PLAY
                        | PlaybackState.ACTION_PAUSE
                        | PlaybackState.ACTION_PLAY_PAUSE
                        | PlaybackState.ACTION_SKIP_TO_NEXT
                        | PlaybackState.ACTION_SKIP_TO_PREVIOUS
                        | PlaybackState.ACTION_SEEK_TO
                        | PlaybackState.ACTION_STOP;
        float speed = state.playing ? 1f : 0f;
        PlaybackState.Builder builder = new PlaybackState.Builder()
                .setActions(actions)
                .setState(playbackState, state.positionMs, speed, SystemClock.elapsedRealtime());
        mediaSession.setPlaybackState(builder.build());
    }

    private String metadataKey(SessionStateStore.Data state, Bitmap artwork) {
        return SessionStateStore.notificationSignature(state) + "||" + (artwork != null ? "1:" + state.artworkUrl : "0:");
    }

    private void updateMetadata(SessionStateStore.Data state, Bitmap artwork) {
        String key = metadataKey(state, artwork);
        if (key.equals(lastMetadataKey)) {
            return;
        }
        String title = state.title == null ? "" : state.title;
        String artist = state.artist == null ? "" : state.artist;
        String album = state.album == null ? "" : state.album;
        String subtitle = album.isEmpty() ? artist : (artist.isEmpty() ? album : artist + " - " + album);
        MediaMetadata.Builder builder = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_TITLE, title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                .putString(MediaMetadata.METADATA_KEY_DISPLAY_SUBTITLE, subtitle)
                .putString(MediaMetadata.METADATA_KEY_ALBUM, album)
                .putLong(MediaMetadata.METADATA_KEY_DURATION, state.durationMs);
        if (artwork != null) {
            builder.putBitmap(MediaMetadata.METADATA_KEY_ART, artwork);
        }
        mediaSession.setMetadata(builder.build());
        lastMetadataKey = key;
    }

    @SuppressLint("WakelockTimeout")
    private void updateWakeLock(boolean keepAwake) {
        if (wakeLock == null) {
            return;
        }
        if (keepAwake) {
            if (!wakeLock.isHeld()) {
                wakeLock.acquire();
            }
        } else if (wakeLock.isHeld()) {
            wakeLock.release();
        }
    }

    private void releaseWakeLock() {
        if (wakeLock != null && wakeLock.isHeld()) {
            try {
                wakeLock.release();
            } catch (Exception e) {
                Log.w(TAG, "释放 WakeLock 失败", e);
            }
        }
    }

    private PendingIntent contentPendingIntent() {
        Intent intent = new Intent(this, MainActivity.class);
        intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        return PendingIntent.getActivity(
                this,
                REQUEST_CONTENT,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private PendingIntent servicePendingIntent(String action, int requestCode) {
        Intent intent = new Intent(this, PlaybackService.class).setAction(action);
        return PendingIntent.getService(
                this,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    private Notification.Action buildAction(int iconRes, String title, PendingIntent pendingIntent) {
        return new Notification.Action.Builder(
                        Icon.createWithResource(this, iconRes),
                        title,
                        pendingIntent)
                .build();
    }

    @SuppressWarnings("deprecation")
    private Notification.Builder createNotificationBuilder() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            return new Notification.Builder(this, CHANNEL_ID);
        }
        return new Notification.Builder(this);
    }

    private Notification buildNotification(SessionStateStore.Data state, Bitmap artwork) {
        boolean active = state.playing || state.loading;
        String title = state.title == null || state.title.isEmpty() ? getString(R.string.app_name) : state.title;
        String artist = state.artist == null ? "" : state.artist;
        String album = state.album == null ? "" : state.album;
        String contentText = !artist.isEmpty() ? artist : album;

        Notification.Action prevAction = buildAction(
                android.R.drawable.ic_media_previous,
                "上一首",
                servicePendingIntent(PlaybackCommands.ACTION_PREV, REQUEST_PREV));
        Notification.Action toggleAction;
        if (active) {
            toggleAction = buildAction(
                    android.R.drawable.ic_media_pause,
                    "暂停",
                    servicePendingIntent(PlaybackCommands.ACTION_PAUSE, REQUEST_PAUSE));
        } else {
            toggleAction = buildAction(
                    android.R.drawable.ic_media_play,
                    "播放",
                    servicePendingIntent(PlaybackCommands.ACTION_PLAY, REQUEST_PLAY));
        }
        Notification.Action nextAction = buildAction(
                android.R.drawable.ic_media_next,
                "下一首",
                servicePendingIntent(PlaybackCommands.ACTION_NEXT, REQUEST_NEXT));

        Notification.Builder builder = createNotificationBuilder()
                .setSmallIcon(R.drawable.ic_stat_music)
                .setContentTitle(title)
                .setContentText(contentText)
                .setCategory(Notification.CATEGORY_TRANSPORT)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setAutoCancel(false)
                .setOngoing(state.playing)
                .setDeleteIntent(servicePendingIntent(PlaybackCommands.ACTION_STOP, REQUEST_STOP))
                .setContentIntent(contentPendingIntent())
                .addAction(prevAction)
                .addAction(toggleAction)
                .addAction(nextAction);
        if (artwork != null) {
            builder.setLargeIcon(artwork);
        }
        if (mediaSession != null) {
            builder.setStyle(new Notification.MediaStyle()
                    .setMediaSession(mediaSession.getSessionToken())
                    .setShowActionsInCompactView(0, 1, 2));
        }
        return builder.build();
    }

    private Bitmap lookupArtwork(String url) {
        if (url == null || url.isEmpty()) {
            return null;
        }
        return artworkCache.get(url);
    }

    private void ensureArtwork(final SessionStateStore.Data state) {
        final String url = state.artworkUrl;
        if (url == null || url.isEmpty()) {
            return;
        }
        if (url.equals(pendingArtworkUrl) || url.equals(failedArtworkUrl)) {
            return;
        }
        if (lookupArtwork(url) != null) {
            return;
        }
        final ExecutorService executor = artworkExecutor;
        if (executor == null) {
            return;
        }
        pendingArtworkUrl = url;
        final long expectedSongId = state.songId;
        executor.execute(() -> {
            HttpURLConnection connection = null;
            Bitmap bitmap = null;
            try {
                connection = (HttpURLConnection) URI.create(url).toURL().openConnection();
                connection.setConnectTimeout(5000);
                connection.setReadTimeout(5000);
                connection.setInstanceFollowRedirects(true);
                connection.connect();
                int responseCode = connection.getResponseCode();
                if (responseCode >= 200 && responseCode < 300) {
                    try (InputStream input = connection.getInputStream()) {
                        bitmap = BitmapFactory.decodeStream(input);
                    }
                }
            } catch (Exception | OutOfMemoryError e) {
                bitmap = null;
            } finally {
                if (connection != null) {
                    try {
                        connection.disconnect();
                    } catch (Exception ignored) {
                        // 忽略断开连接时的异常
                    }
                }
            }
            final Bitmap decoded = bitmap == null ? null : scaleArtwork(bitmap);
            mainHandler.post(() -> onArtworkLoaded(url, expectedSongId, decoded));
        });
    }

    private static Bitmap scaleArtwork(Bitmap source) {
        int width = source.getWidth();
        int height = source.getHeight();
        int maxSide = Math.max(width, height);
        if (maxSide <= ARTWORK_MAX_SIZE || maxSide <= 0) {
            return source;
        }
        float ratio = (float) ARTWORK_MAX_SIZE / (float) maxSide;
        int targetWidth = Math.max(1, Math.round(width * ratio));
        int targetHeight = Math.max(1, Math.round(height * ratio));
        return Bitmap.createScaledBitmap(source, targetWidth, targetHeight, true);
    }

    private void onArtworkLoaded(String url, long expectedSongId, Bitmap bitmap) {
        if (url.equals(pendingArtworkUrl)) {
            pendingArtworkUrl = null;
        }
        if (destroyed) {
            return;
        }
        if (bitmap == null) {
            failedArtworkUrl = url;
            return;
        }
        artworkCache.put(url, bitmap);
        if (url.equals(failedArtworkUrl)) {
            failedArtworkUrl = null;
        }
        SessionStateStore.Data current = SessionStateStore.snapshot();
        if (current.songId == expectedSongId) {
            refreshFromState();
        }
    }

    /** 立即退出前台并停止服务，不再按快照刷新，避免被旧状态复活。 */
    private void teardownAndStop() {
        if (destroyed) {
            return;
        }
        destroyed = true;
        releaseWakeLock();
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Exception e) {
            Log.w(TAG, "退出前台失败", e);
        }
        foregroundStarted = false;
        if (notificationManager != null) {
            try {
                notificationManager.cancel(NOTIFICATION_ID);
            } catch (Exception ignored) {
                // 忽略取消通知异常
            }
        }
        if (activeInstance == this) {
            activeInstance = null;
        }
        stopSelf();
    }

    private static void emitMediaCommand(String command, Long positionMs) {
        NextMusicMediaPlugin.emitMediaCommand(command, positionMs);
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        super.onTaskRemoved(rootIntent);
        emitMediaCommand(PlaybackCommands.CMD_PAUSE, null);
        runOnMain(this::teardownAndStop);
    }

    @Override
    public void onDestroy() {
        destroyed = true;
        releaseWakeLock();
        wakeLock = null;
        if (mediaSession != null) {
            try {
                mediaSession.setActive(false);
            } catch (Exception ignored) {
                // 忽略停用会话异常
            }
            try {
                mediaSession.release();
            } catch (Exception ignored) {
                // 忽略释放会话异常
            }
            mediaSession = null;
        }
        try {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } catch (Exception ignored) {
            // 忽略退出前台异常
        }
        foregroundStarted = false;
        if (notificationManager != null) {
            try {
                notificationManager.cancel(NOTIFICATION_ID);
            } catch (Exception ignored) {
                // 忽略取消通知异常
            }
        }
        if (artworkExecutor != null) {
            artworkExecutor.shutdownNow();
            artworkExecutor = null;
        }
        artworkCache.clear();
        pendingArtworkUrl = null;
        failedArtworkUrl = null;
        if (activeInstance == this) {
            activeInstance = null;
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
