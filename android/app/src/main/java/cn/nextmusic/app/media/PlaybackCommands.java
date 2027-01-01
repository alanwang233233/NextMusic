package cn.nextmusic.app.media;

/**
 * 媒体控制命令与通知 Intent 动作常量（纯 Java，不依赖 Android，可在宿主 JVM 单测）。
 *
 * <p>每个通知按钮使用唯一的 action 字符串，避免 PendingIntent.filterEquals 命中同一 Intent
 * 而互相覆盖。命令常量的取值与渲染层 applyMediaCommand 的 command 字面量一致。
 */
public final class PlaybackCommands {

    public static final String CMD_PLAY = "play";
    public static final String CMD_PAUSE = "pause";
    public static final String CMD_NEXT = "next";
    public static final String CMD_PREV = "prev";
    public static final String CMD_STOP = "stop";
    public static final String CMD_SEEK = "seek";
    public static final String CMD_SEEKBACKWARD = "seekbackward";
    public static final String CMD_SEEKFORWARD = "seekforward";

    public static final String ACTION_PREFIX = "cn.nextmusic.app.media.action.";
    public static final String ACTION_SYNC = ACTION_PREFIX + "SYNC";
    public static final String ACTION_PREV = ACTION_PREFIX + "PREV";
    public static final String ACTION_PLAY = ACTION_PREFIX + "PLAY";
    public static final String ACTION_PAUSE = ACTION_PREFIX + "PAUSE";
    public static final String ACTION_NEXT = ACTION_PREFIX + "NEXT";
    public static final String ACTION_STOP = ACTION_PREFIX + "STOP";

    private PlaybackCommands() {}

    /** 通知按钮 action 到媒体控制命令的映射；未知 action 返回 null。 */
    public static String commandForNotificationAction(String action) {
        if (action == null) {
            return null;
        }
        switch (action) {
            case ACTION_PREV:
                return CMD_PREV;
            case ACTION_PLAY:
                return CMD_PLAY;
            case ACTION_PAUSE:
                return CMD_PAUSE;
            case ACTION_NEXT:
                return CMD_NEXT;
            default:
                return null;
        }
    }
}
