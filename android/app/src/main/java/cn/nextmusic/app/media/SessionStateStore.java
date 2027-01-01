package cn.nextmusic.app.media;

/**
 * 播放会话状态的线程安全持有者（纯 Java，不依赖 Android，可在宿主 JVM 单测）。
 *
 * <p>插件写入最新快照，前台服务读取副本用于通知与 MediaSession 元数据；所有对外返回的
 * Data 都是深拷贝，避免调用方修改内部状态。
 */
public final class SessionStateStore {

    /** 会话状态快照。字段与渲染层 updateState 载荷一一对应。 */
    public static final class Data {
        public long songId = 0;
        public String title = "";
        public String artist = "";
        public String album = "";
        public String artworkUrl = "";
        public long durationMs = 0;
        public long positionMs = 0;
        public boolean playing = false;
        public boolean loading = false;
        public boolean canPrev = false;
        public boolean canNext = false;
    }

    private static Data current = new Data();

    private SessionStateStore() {}

    /** 深拷贝，null 返回空快照。 */
    public static Data copy(Data src) {
        Data copy = new Data();
        if (src == null) {
            return copy;
        }
        copy.songId = src.songId;
        copy.title = src.title == null ? "" : src.title;
        copy.artist = src.artist == null ? "" : src.artist;
        copy.album = src.album == null ? "" : src.album;
        copy.artworkUrl = src.artworkUrl == null ? "" : src.artworkUrl;
        copy.durationMs = src.durationMs;
        copy.positionMs = src.positionMs;
        copy.playing = src.playing;
        copy.loading = src.loading;
        copy.canPrev = src.canPrev;
        copy.canNext = src.canNext;
        return copy;
    }

    /**
     * 通知内容签名：只包含会改变通知展示的字段，不含高频变化的 positionMs / durationMs
     * （进度由 MediaSession PlaybackState 自行推算）。
     */
    public static String notificationSignature(Data d) {
        Data data = d == null ? new Data() : d;
        return data.songId
                + "|"
                + safe(data.title)
                + "|"
                + safe(data.artist)
                + "|"
                + safe(data.album)
                + "|"
                + safe(data.artworkUrl)
                + "|"
                + data.playing
                + "|"
                + data.loading
                + "|"
                + data.canPrev
                + "|"
                + data.canNext;
    }

    private static String safe(String value) {
        return value == null ? "" : value;
    }

    /** 写入最新状态副本。 */
    public static synchronized void set(Data d) {
        current = copy(d);
    }

    /** 读取当前状态副本。 */
    public static synchronized Data snapshot() {
        return copy(current);
    }

    /** 清空为空快照（songId == 0）。 */
    public static synchronized void clear() {
        current = new Data();
    }
}
