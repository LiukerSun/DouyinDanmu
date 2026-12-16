// Local container pipeline. Upstream frames are decoded here, never in the UI.
#include "douyin.pb.h"
#include "ingest.pb.h"
#include <httplib.h>
#include <nlohmann/json.hpp>
#include <sqlite3.h>
#ifndef PIPELINE_PORTABLE
#include <hiredis/hiredis.h>
#include <amqp.h>
#include <amqp_tcp_socket.h>
#endif
#ifndef PIPELINE_VERSION
#define PIPELINE_VERSION "dev"
#endif
#include <boost/asio.hpp>
#include <boost/beast.hpp>
#include <zlib.h>
#include <atomic>
#include <chrono>
#include <csignal>
#include <deque>
#include <filesystem>
#include <iomanip>
#include <iostream>
#include <map>
#include <mutex>
#include <regex>
#include <sstream>
#include <thread>
#ifdef GetMessage
#undef GetMessage
#endif

using json = nlohmann::json;
namespace net = boost::asio;
namespace beast = boost::beast;
namespace websocket = beast::websocket;
using tcp = net::ip::tcp;
static std::atomic<bool> running{true}, mq_ready{false}, vacuum_requested{false}, vacuum_running{false}, startup_ready{false};
static std::atomic<bool> indexing_archive{false};
static int64_t now_ms() { return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::system_clock::now().time_since_epoch()).count(); }
static std::string env(const char* key, const char* fallback) { const char* v = std::getenv(key); return v ? v : fallback; }
#include "sha256.inc"
#include "gzip_codec.inc"
#include "body_codec.inc"

#ifndef PIPELINE_PORTABLE
static std::string bytes(amqp_bytes_t b) { return std::string(static_cast<char*>(b.bytes), b.len); }
#endif

class Statement {
    sqlite3_stmt* stmt = nullptr;
public:
    Statement(sqlite3* db, const char* sql) { if (sqlite3_prepare_v2(db, sql, -1, &stmt, nullptr) != SQLITE_OK) throw std::runtime_error(sqlite3_errmsg(db)); }
    ~Statement() { sqlite3_finalize(stmt); }
    Statement& text(int i, const std::string& s) { sqlite3_bind_text(stmt, i, s.data(), s.size(), SQLITE_TRANSIENT); return *this; }
    Statement& blob(int i, const std::string& s) { sqlite3_bind_blob(stmt, i, s.data(), s.size(), SQLITE_TRANSIENT); return *this; }
    Statement& num(int i, int64_t n) { sqlite3_bind_int64(stmt, i, n); return *this; }
    bool row() { int r = sqlite3_step(stmt); if (r != SQLITE_ROW && r != SQLITE_DONE) throw std::runtime_error(sqlite3_errmsg(sqlite3_db_handle(stmt))); return r == SQLITE_ROW; }
    int64_t number(int i) { return sqlite3_column_int64(stmt, i); }
    std::string str(int i) { auto p = sqlite3_column_text(stmt, i); return p ? reinterpret_cast<const char*>(p) : ""; }
    std::string binary(int i) { auto p=sqlite3_column_blob(stmt,i);return p?std::string(static_cast<const char*>(p),sqlite3_column_bytes(stmt,i)):""; }
    // Blob-safe read of a body column with transparent decompression. str()
    // truncates at the first embedded NUL, which gzip output contains.
    std::string decoded(int i) {
        const auto type=sqlite3_column_type(stmt,i);
        if(type==SQLITE_NULL) return "";
        auto raw=binary(i);
        if(type==SQLITE_BLOB && !is_compressed_body(raw.data(),raw.size())) throw std::runtime_error("undecodable body");
        return decode_body(raw);
    }
    int stored_type(int i) { return sqlite3_column_type(stmt,i); }
};
// Bind a JSON body in its stored form: plain TEXT under the size floor or when
// COMPRESSION=off, gzip BLOB otherwise.
static void bind_body(Statement& s, int i, const std::string& plain) {
    if(body_stays_text(plain)) s.text(i,plain); else s.blob(i,gzip_encode(plain));
}
// Rebind a previously captured raw value in its original representation, for
// optimistic-concurrency clauses like WHERE body=?.
static void bind_stored(Statement& s, int i, const std::string& raw, int type) {
    if(type==SQLITE_BLOB) s.blob(i,raw); else s.text(i,raw);
}

static constexpr char room_id_pattern[] = "[A-Za-z0-9_][A-Za-z0-9._]{0,31}";
static bool valid_room_id(const std::string& id) {
    static const std::regex pattern(room_id_pattern);
    return id.size() <= 32 && std::regex_match(id, pattern);
}

#include "message_search.inc"
#include "message_presentation.inc"
#include "analytics.inc"
#include "startup_options.inc"

class Store {
    sqlite3* db = nullptr;
    std::string database_path;
    std::mutex mutex, maintenance_mutex;
    json maintenance_snapshot=json::object();
    void exec(const char* sql) { char* err = nullptr; if (sqlite3_exec(db, sql, nullptr, nullptr, &err) != SQLITE_OK) { std::string message = err ? err : "database failure"; sqlite3_free(err); throw std::runtime_error(message); } }
    json stats_unlocked(const std::string& live) {
        Statement q(db, "SELECT chat,gift,enter_count,likes,online,total,COALESCE((SELECT quantity FROM gift_totals WHERE live_id=rooms.live_id),0) FROM rooms WHERE live_id=?"); q.text(1, live);
        if (!q.row()) return json::object();
        return {{"chat",q.number(0)},{"gift",q.number(1)},{"gift_quantity",q.number(6)},{"enter",q.number(2)},{"like",q.number(3)},{"online",q.number(4)},{"total",q.number(5)}};
    }
    json events_unlocked(const std::string& live, int64_t after, int limit, bool presentation=false) {
        Statement q(db, "SELECT e.id,e.body,p.fields FROM events e LEFT JOIN event_presentations p ON p.event_id=e.event_id WHERE e.live_id=? AND e.id>? ORDER BY e.id LIMIT ?"); q.text(1,live).num(2,after).num(3,limit);
        json list = json::array(); while(q.row()) {
            auto e = json::parse(q.decoded(1));
            const auto overlay=q.decoded(2);
            if(presentation && !overlay.empty())e.update(json::parse(overlay));
            e["seq"] = std::to_string(q.number(0)); list.push_back(e);
        } return list;
    }
    void save_presentation_unlocked(const json& fact,const json& presentation) {
        json fields=json::object();
        for(auto it=presentation.begin();it!=presentation.end();++it)
            if(!fact.contains(it.key()) || fact.at(it.key())!=it.value())fields[it.key()]=it.value();
        if(fields.empty())return;
        Statement insert(db,"INSERT INTO event_presentations(event_id,fields) VALUES(?,?) ON CONFLICT(event_id) DO UPDATE SET fields=excluded.fields");
        insert.text(1,fact.at("event_id")); bind_body(insert,2,fields.dump()); insert.row();
    }
    #include "connection_state_store.inc"
    #include "analytics_store.inc"
    #include "session_store.inc"
public:
    explicit Store(bool defer_archive_index=false) {
        database_path = env("DATABASE_PATH", "/data/pipeline.db"); std::filesystem::create_directories(std::filesystem::path(database_path).parent_path());
        if (sqlite3_open(database_path.c_str(), &db) != SQLITE_OK) throw std::runtime_error("Cannot open database");
        sqlite3_busy_timeout(db, 3000);
        register_feed_visibility(db);
        register_body_codecs(db);
        exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;");
        exec(R"SQL(
          CREATE TABLE IF NOT EXISTS rooms(live_id TEXT PRIMARY KEY,source TEXT NOT NULL,title TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,version INTEGER NOT NULL DEFAULT 1,status TEXT NOT NULL DEFAULT 'connecting',detail TEXT NOT NULL DEFAULT '',chat INTEGER DEFAULT 0,gift INTEGER DEFAULT 0,enter_count INTEGER DEFAULT 0,likes INTEGER DEFAULT 0,online INTEGER DEFAULT 0,total INTEGER DEFAULT 0,updated_at INTEGER DEFAULT 0);
          CREATE TABLE IF NOT EXISTS room_removals(live_id TEXT PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS receipts(frame_id TEXT PRIMARY KEY,hash TEXT NOT NULL,created_at INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT UNIQUE NOT NULL,live_id TEXT NOT NULL,body TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS events_room_seq ON events(live_id,id);
          CREATE TABLE IF NOT EXISTS quarantine(id TEXT PRIMARY KEY,frame_id TEXT,reason TEXT NOT NULL,raw BLOB NOT NULL,created_at INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS collector_state(id INTEGER PRIMARY KEY CHECK(id=1),body TEXT NOT NULL,seen_at INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS room_metadata(live_id TEXT PRIMARY KEY,body TEXT NOT NULL,checked_at INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS message_views(live_id TEXT NOT NULL,display_id TEXT NOT NULL,last_seq INTEGER NOT NULL,body TEXT NOT NULL,PRIMARY KEY(live_id,display_id));
          CREATE INDEX IF NOT EXISTS message_views_room_seq ON message_views(live_id,last_seq);
          CREATE INDEX IF NOT EXISTS message_views_room_state ON message_views(live_id,json_extract(body,'$.type'),last_seq DESC) WHERE json_extract(body,'$.type') IN ('online_count','audience_rank');
          CREATE INDEX IF NOT EXISTS message_views_gift_group ON message_views(live_id,json_extract(body,'$.gift_group_key'));
          CREATE TABLE IF NOT EXISTS gift_totals(live_id TEXT PRIMARY KEY,quantity INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE IF NOT EXISTS schema_migrations(name TEXT PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS event_details(event_id TEXT PRIMARY KEY,body TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS event_presentations(event_id TEXT PRIMARY KEY,fields TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS room_connection_state(live_id TEXT PRIMARY KEY,desired_version INTEGER NOT NULL,session_id TEXT NOT NULL,session_seq TEXT NOT NULL,observed_at INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS live_sessions(id INTEGER PRIMARY KEY AUTOINCREMENT,live_id TEXT NOT NULL,room_id TEXT NOT NULL DEFAULT '',started_at_ms INTEGER NOT NULL,ended_at_ms INTEGER,start_source TEXT NOT NULL,end_source TEXT,peak_online INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL);
          CREATE INDEX IF NOT EXISTS live_sessions_room_time ON live_sessions(live_id,started_at_ms DESC,id DESC);
          CREATE UNIQUE INDEX IF NOT EXISTS live_sessions_open ON live_sessions(live_id) WHERE ended_at_ms IS NULL;
          CREATE TABLE IF NOT EXISTS quarantine_resolutions(id TEXT PRIMARY KEY,resolved_at INTEGER NOT NULL);
          CREATE TABLE IF NOT EXISTS compression_state(scope TEXT PRIMARY KEY,last_rowid INTEGER NOT NULL DEFAULT 0,done INTEGER NOT NULL DEFAULT 0,updated_at INTEGER NOT NULL DEFAULT 0);
        )SQL");
        // Keep the append-only delivery journal; snapshots read one current row
        // per streak. Migrate existing records once without replaying business effects.
        exec("BEGIN IMMEDIATE");
        try {
            Statement migrated(db,"SELECT name FROM schema_migrations WHERE name='message_views_v1'");
            if(!migrated.row()) {
                exec(R"SQL(
                  INSERT INTO message_views(live_id,display_id,last_seq,body)
                    SELECT live_id,event_id,id,decode_body(body) FROM events;
                  INSERT INTO gift_totals(live_id,quantity)
                    SELECT live_id,SUM(COALESCE(json_extract(body,'$.gift_count'),1))
                    FROM message_views WHERE json_extract(body,'$.type')='gift' GROUP BY live_id;
                  INSERT INTO schema_migrations VALUES('message_views_v1');
                )SQL");
            }
            exec("COMMIT");
        } catch(...) { exec("ROLLBACK"); throw; }
        analytics_initialize();
        sessions_initialize();
        compression_initialize();
        if(!defer_archive_index)initialize_archive_index();
    }
    ~Store() { sqlite3_close(db); }
    json rooms() {
        std::lock_guard<std::mutex> guard(mutex); json result=json::array();
        Statement q(db,"SELECT r.live_id,r.source,r.title,r.enabled,r.version,r.status,r.detail,r.updated_at,m.body,m.checked_at FROM rooms r LEFT JOIN room_metadata m ON m.live_id=r.live_id WHERE NOT EXISTS(SELECT 1 FROM room_removals removed WHERE removed.live_id=r.live_id) ORDER BY r.source,r.title");
        while(q.row()) {
            auto metadata=q.str(8).empty()?json(nullptr):json::parse(q.str(8));
            result.push_back({{"live_id",q.str(0)},{"source",q.str(1)},{"title",q.str(2)},{"enabled",q.number(3)!=0},{"version",q.number(4)},{"status",q.str(5)},{"detail",q.str(6)},{"updated_at",q.number(7)},{"stats",stats_unlocked(q.str(0))},{"metadata",metadata},{"metadata_stale",q.number(9)==0 || now_ms()-q.number(9)>180000}});
        }
        return result;
    }
    void target(const std::string& live, const std::string& source, bool enabled) {
        std::lock_guard<std::mutex> guard(mutex);
        exec("BEGIN IMMEDIATE");
        try {
            Statement q(db,"INSERT INTO rooms(live_id,source,title,enabled,status) VALUES(?,?,?,?,?) ON CONFLICT(live_id) DO UPDATE SET enabled=excluded.enabled,version=rooms.version+1,status=excluded.status,detail=''");
            q.text(1,live).text(2,source).text(3,source=="demo" ? "演示直播间 · 消息管线" : "抖音直播间 " + live).num(4,enabled).text(5,enabled?"connecting":"stopped").row();
            // Only an explicit add/resume restores membership. A delayed pause
            // request must not bring a removed target back into the list.
            if(enabled) {Statement restore(db,"DELETE FROM room_removals WHERE live_id=?");restore.text(1,live).row();}
            exec("COMMIT");
        } catch(...) {exec("ROLLBACK");throw;}
    }
    bool remove_target(const std::string& live) {
        std::lock_guard<std::mutex> guard(mutex);
        exec("BEGIN IMMEDIATE");
        try {
            Statement exists(db,"SELECT live_id FROM rooms WHERE live_id=?");exists.text(1,live);
            if(!exists.row()){exec("COMMIT");return false;}
            // Keep the room row: history queries join it and its version must
            // never reset, or buffered old-session state could become current.
            Statement stop(db,"UPDATE rooms SET enabled=0,version=version+1,status='stopped',detail='' WHERE live_id=? AND NOT EXISTS(SELECT 1 FROM room_removals WHERE live_id=?)");
            stop.text(1,live).text(2,live).row();
            Statement hide(db,"INSERT OR IGNORE INTO room_removals(live_id) VALUES(?)");hide.text(1,live).row();
            exec("COMMIT");return true;
        } catch(...) {exec("ROLLBACK");throw;}
    }
    json snapshot(const std::string& live) {
        std::lock_guard<std::mutex> guard(mutex);
        Statement cursor(db,"SELECT COALESCE(MAX(id),0) FROM events WHERE live_id=?");cursor.text(1,live);cursor.row();
        const auto high=cursor.number(0);
        Statement q(db,"SELECT last_seq,body FROM message_views WHERE live_id=? AND feed_visible(body) ORDER BY last_seq DESC LIMIT 100");q.text(1,live);
        json list=json::array(),latest=json::array();
        while(q.row()) {auto e=json::parse(q.str(1));e["seq"]=std::to_string(q.number(0));list.push_back(e);}
        for(const char* type:{"online_count","audience_rank"}) {
            Statement state(db,"SELECT last_seq,body FROM message_views WHERE live_id=? AND json_extract(body,'$.type')=? AND json_extract(body,'$.type') IN ('online_count','audience_rank') AND (json_extract(body,'$.online_count') IS NOT NULL OR json_type(body,'$.audience_ranks')='array') ORDER BY last_seq DESC LIMIT 1");state.text(1,live).text(2,type);
            if(state.row()){auto e=json::parse(state.str(1));e["seq"]=std::to_string(state.number(0));auto projected=projected_room_state(e);if(!projected.is_null())latest.push_back(std::move(projected));}
        }
        std::reverse(list.begin(),list.end());return {{"events",list},{"state_events",latest},{"through_seq",std::to_string(high)},{"stats",stats_unlocked(live)}};
    }
    #include "archive_index.inc"
    #include "message_search_store.inc"
    json events(const std::string& live, int64_t after, int limit=200) { std::lock_guard<std::mutex> guard(mutex); return events_unlocked(live,after,limit); }
    json frontend_batch(const std::string& live,int64_t after,int limit=200) {
        std::lock_guard<std::mutex> guard(mutex);
        const auto journal=events_unlocked(live,after,limit,true);
        json visible=json::array(),states=json::array(),latest=json::object();
        for(const auto& event:journal) {
            if(feed_visible(event))visible.push_back(event);
            auto state=projected_room_state(event);if(!state.is_null()){const auto type=state.at("type").get<std::string>();latest[type]=std::move(state);}
        }
        for(const char* type:{"online_count","audience_rank"})if(latest.contains(type))states.push_back(std::move(latest[type]));
        // Advance over hidden-only batches too, including on reconnect. Using
        // visible.back() here would replay configuration forever or skip actions.
        return {{"events",visible},{"state_events",states},{"through_seq",journal.empty()?std::to_string(after):journal.back().at("seq").get<std::string>()}};
    }
    json stats(const std::string& live) { std::lock_guard<std::mutex> guard(mutex); return stats_unlocked(live); }
    json receipts(const json& ids) {
        std::lock_guard<std::mutex> guard(mutex); json found=json::array();
        for(const auto& id:ids) { Statement q(db,"SELECT frame_id FROM receipts WHERE frame_id=?"); q.text(1,id.get<std::string>()); if(q.row()) found.push_back(q.str(0)); } return found;
    }
    void heartbeat(const json& body) {
        std::lock_guard<std::mutex> guard(mutex);
        exec("BEGIN IMMEDIATE");
        try {
            Statement q(db,"INSERT INTO collector_state VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,seen_at=excluded.seen_at");q.text(1,body.dump()).num(2,now_ms()).row();
            if(body.contains("room_states"))for(const auto& state:body.at("room_states")) {
                pipeline::RawFrameEnvelope observation;
                observation.set_live_id(state.at("live_id").get<std::string>());
                observation.set_desired_version(state.at("desired_version").get<uint64_t>());
                observation.set_session_id(state.at("session_id").get<std::string>());
                const auto sequence=state.at("session_seq").get<std::string>();
                if(sequence.empty() || sequence.find_first_not_of("0123456789")!=std::string::npos)throw std::invalid_argument("Invalid observation sequence");
                observation.set_session_seq(std::stoull(sequence));
                observation.set_received_at_ms(state.at("observed_at_ms").get<int64_t>());
                observe_connection_unlocked(observation,state.at("status").get<std::string>(),state.value("detail",""));
            }
            exec("COMMIT");
        } catch(...) {exec("ROLLBACK");throw;}
    }
    json overview() {
        std::lock_guard<std::mutex> guard(mutex); json o;
        Statement q(db,"SELECT (SELECT COUNT(*) FROM receipts),(SELECT COUNT(*) FROM events),(SELECT COUNT(*) FROM quarantine q WHERE NOT EXISTS(SELECT 1 FROM quarantine_resolutions r WHERE r.id=q.id))"); q.row();
        o={{"frames",q.number(0)},{"events",q.number(1)},{"quarantine",q.number(2)},{"rabbitmq",mq_ready.load()},{"database",true},{"pipeline","RabbitMQ → C++ Protobuf → SQLite → C++ WebSocket"}};
        Statement c(db,"SELECT body,seen_at FROM collector_state WHERE id=1");
        if(c.row()) { o["collector"]=json::parse(c.str(0)); o["collector"]["online"]=now_ms()-c.number(1)<15000; } else o["collector"]={{"online",false}};
        Statement pages(db,"PRAGMA page_count"),size(db,"PRAGMA page_size");
        pages.row();size.row();
        o["database_bytes"]=pages.number(0)*size.number(0);
        std::error_code ec;const auto wal=std::filesystem::file_size(std::filesystem::path(database_path+"-wal"),ec);
        o["wal_bytes"]=ec?0:int64_t(wal);
        o["maintenance"]=maintenance_status();
        return o;
    }
    json message_detail(const std::string& event_id) {
        std::lock_guard<std::mutex> guard(mutex);
        Statement q(db,"SELECT e.body,d.body FROM events e LEFT JOIN event_details d ON d.event_id=e.event_id WHERE e.event_id=?");q.text(1,event_id);
        if(!q.row())return nullptr;
        const auto event=q.decoded(0),details=q.decoded(1);
        return {{"event",json::parse(event)},{"details",details.empty()?json(nullptr):json::parse(details)}};
    }
    json message_methods(const std::string& room) {
        std::lock_guard<std::mutex> guard(mutex);
        Statement q(db,R"SQL(SELECT COALESCE(json_extract(decode_body(v.body),'$.method'),json_extract(decode_body(v.body),'$.type')),COALESCE(json_extract(decode_body(v.body),'$.parse_status'),'legacy'),COUNT(*)
            FROM events v JOIN rooms r ON r.live_id=v.live_id WHERE r.source='douyin' AND feed_visible(v.body) AND (?='' OR v.live_id=?) GROUP BY 1,2 ORDER BY 3 DESC)SQL");
        q.text(1,room).text(2,room);json list=json::array();
        while(q.row())list.push_back({{"method",q.str(0)},{"parse_status",q.str(1)},{"count",q.number(2)}});
        return list;
    }
    #include "compression_store.inc"
    void commit(const pipeline::RawFrameEnvelope& frame, const std::string& raw, const json& parsed, const json& errors, bool replay=false) {
        std::lock_guard<std::mutex> guard(mutex); auto hash=digest(raw);
        Statement receipt(db,"SELECT hash FROM receipts WHERE frame_id=?"); receipt.text(1,frame.frame_id());
        if(receipt.row()) { if(receipt.str(0)!=hash) throw std::runtime_error("frame_id checksum conflict"); if(!replay)return; }
        exec("BEGIN IMMEDIATE");
        try {
            if(frame.kind()=="collector_status" && !replay && errors.empty()) {
                auto status=json::parse(frame.payload());
                observe_connection_unlocked(frame,status.value("status","unknown"),status.value("detail",""));
            }
            // Fresh upstream data proves this connection is receiving. Recover
            // already-stuck status without reconnecting or counting replay as live.
            const auto age=now_ms()-frame.received_at_ms();
            if(frame.kind()=="upstream_frame" && !replay && errors.empty() && age>=-5000 && age<30000) {
                observe_connection_unlocked(frame,"collecting","已连接，正在接收直播数据");
            }
            if(frame.kind()=="room_metadata") {
                const auto metadata=json::parse(frame.payload());
                // A late delivery from a previous target version cannot overwrite current state.
                Statement target(db,"SELECT version,enabled FROM rooms WHERE live_id=?"); target.text(1,frame.live_id());
                if(target.row() && target.number(1)!=0 && target.number(0)==int64_t(frame.desired_version())) {
                    Statement q(db,"INSERT INTO room_metadata(live_id,body,checked_at) VALUES(?,?,?) ON CONFLICT(live_id) DO UPDATE SET body=excluded.body,checked_at=excluded.checked_at WHERE excluded.checked_at>room_metadata.checked_at");
                    q.text(1,frame.live_id()).text(2,metadata.dump()).num(3,metadata.at("checked_at_ms").get<int64_t>()).row();
                    if(!replay && sqlite3_changes(db)>0) {
                        const auto checked=metadata.at("checked_at_ms").get<int64_t>();
                        const auto state=metadata.value("live_status","unknown");
                        const auto started=metadata.contains("live_started_at_ms") && metadata.at("live_started_at_ms").is_number_integer()?metadata.at("live_started_at_ms").get<int64_t>():int64_t(0);
                        if(state=="live")session_activity_unlocked(frame.live_id(),metadata.value("room_id",""),checked,"metadata_live",started);
                        else if(state=="offline")session_end_unlocked(frame.live_id(),checked,"metadata_offline");
                    }
                }
            }
            for(auto e:parsed) {
                e["live_id"]=frame.live_id(); e["room_id"]=frame.room_id(); e["source"]=frame.source(); e["received_at_ms"]=frame.received_at_ms();
                e["persisted_at_ms"]=now_ms();
                const std::string type=e.at("type"), event_id=e.at("event_id");
                Statement seen(db,"SELECT id,body,live_id FROM events WHERE event_id=?");seen.text(1,event_id);
                bool existing=seen.row(),recovering=false;
                if(existing && replay) {
                    const auto old=json::parse(seen.decoded(1));
                    recovering=old.value("type","")=="parse_error" && type!="parse_error" && e.value("parse_status","")!="failed";
                    if(recovering) {
                        if(seen.str(2)!=frame.live_id())throw std::runtime_error("replay room identity conflict");
                        // Move a failed placeholder to a new outbox sequence so
                        // clients past its hidden cursor can receive the recovery.
                        Statement view(db,"DELETE FROM message_views WHERE live_id=? AND json_extract(body,'$.event_id')=?");view.text(1,frame.live_id()).text(2,event_id).row();
                        const auto removed=sqlite3_changes(db);
                        if(removed){Statement total(db,"UPDATE rooms SET total=total-? WHERE live_id=?");total.num(1,removed).text(2,frame.live_id()).row();}
                        Statement presentation(db,"DELETE FROM event_presentations WHERE event_id=?");presentation.text(1,event_id).row();
                        Statement fact(db,"DELETE FROM analytics_events WHERE seq=?");fact.num(1,seen.number(0)).row();
                        Statement failed(db,"DELETE FROM events WHERE event_id=?");failed.text(1,event_id).row();
                        existing=false;
                    }
                }
                if(e.contains("_details")) {
                    Statement detail(db,recovering?"INSERT INTO event_details VALUES(?,?) ON CONFLICT(event_id) DO UPDATE SET body=excluded.body":"INSERT OR IGNORE INTO event_details VALUES(?,?)");detail.text(1,event_id);bind_body(detail,2,e["_details"].dump());detail.row();e.erase("_details");
                }
                if(existing) {
                    if(replay && e.value("has_details",false)) {
                        // Hydrate metadata without replaying counters or overwriting
                        // historical gift merges/user profile repairs.
                        const auto patch=json{{"method",e["method"]},{"parse_status",e["parse_status"]},{"payload_bytes",e["payload_bytes"]},{"has_details",true},{"parser_version",e.value("parser_version",2)}}.dump();
                        Statement old(db,"UPDATE events SET body=encode_body(json_patch(decode_body(body),?)) WHERE event_id=?");old.text(1,patch).text(2,event_id).row();
                        Statement view(db,"UPDATE message_views SET body=json_patch(body,?) WHERE live_id=? AND json_extract(body,'$.event_id')=?");view.text(1,patch).text(2,frame.live_id()).text(3,event_id).row();
                    }
                    continue;
                }
                auto display_id=e.value("display_id",event_id);
                auto presentation=e;
                if(type=="gift" && !e.value("gift_group_key","").empty()) {
                    // Progress/terminal frames can omit the recipient or gift
                    // details. Continue an identified group only when its
                    // recipient is compatible and exactly one candidate exists.
                    const auto recipient=e.value("recipient_id","");
                    Statement candidates(db,R"SQL(SELECT display_id,body FROM message_views
                      WHERE live_id=? AND json_extract(body,'$.gift_group_key')=?
                      AND (COALESCE(json_extract(body,'$.recipient_id'),'')='' OR ?='' OR json_extract(body,'$.recipient_id')=?)
                      ORDER BY (json_extract(body,'$.recipient_id')=?) DESC LIMIT 2)SQL");
                    candidates.text(1,frame.live_id()).text(2,e.at("gift_group_key")).text(3,recipient).text(4,recipient).text(5,recipient);
                    if(candidates.row()) {
                        const auto candidate_id=candidates.str(0); const auto old=json::parse(candidates.str(1));
                        const bool another=candidates.row();
                        // An explicit recipient can continue its unique exact
                        // match even if unresolved observations also exist.
                        // Otherwise every compatible candidate must be unique.
                        const bool exact=!recipient.empty() && old.value("recipient_id","")==recipient &&
                            (!another || json::parse(candidates.str(1)).value("recipient_id","")!=recipient);
                        if(!another || exact) {
                            display_id=candidate_id;
                            if(recipient.empty()) e["recipient_id"]=old.value("recipient_id","");
                            if(old.value("gift_combo",false) && !e.value("gift_combo",false)) {
                                // Keep established display metadata for sparse
                                // progress without rewriting this delivery's facts.
                                presentation["gift_combo"]=true;
                                presentation["gift_final"]=old.value("gift_final",false)||e.value("repeat_end",uint32_t(0))==1;
                            }
                            if(e.value("gift_name","")=="礼物 "+e.value("gift_id","")) {
                                for(const auto* field:{"gift_name","content"}) if(old.contains(field)) presentation[field]=old[field];
                            }
                        }
                    }
                }
                e["display_id"]=display_id;
                // Identity may be resolved from one compatible group. Values,
                // timestamps and profiles remain facts of this exact delivery.
                for(const auto* field:{"display_id","recipient_id"})if(e.contains(field))presentation[field]=e[field];
                bool new_display=true; int64_t gift_delta=0;
                if(type=="gift") {
                    const auto observed=e.at("gift_count").get<int64_t>();
                    if(observed<1) throw std::runtime_error("invalid gift count");
                    int64_t previous=0; bool finalized=false;
                    Statement current(db,"SELECT body FROM message_views WHERE live_id=? AND display_id=?"); current.text(1,frame.live_id()).text(2,display_id);
                    if(current.row()) {
                        auto old=json::parse(current.str(0)); new_display=false;
                        previous=old.at("gift_count").get<int64_t>(); finalized=old.value("gift_final",false);
                        // Only an established display group may supply an omitted price.
                        if((!e.contains("gift_unit_price") || e.at("gift_unit_price").is_null()) &&
                           old.contains("gift_unit_price") && !old.at("gift_unit_price").is_null())
                             presentation["gift_unit_price"]=old.at("gift_unit_price");
                        // Late progress frames must not roll back richer terminal data.
                        if(observed<previous || (finalized&&!presentation.value("gift_final",false))) {
                            for(const auto* field:{"user_name","user_level","fans_club","gift_name","content","timestamp"}) {
                                if(old.contains(field)) presentation[field]=old[field];
                            }
                        }
                    }
                    const auto count=std::max(previous,observed);
                    presentation["gift_count"]=count; presentation["gift_final"]=finalized||presentation.value("gift_final",false);
                    gift_delta=count-previous;
                }
                Statement ins(db,"INSERT OR IGNORE INTO events(event_id,live_id,body) VALUES(?,?,?)"); ins.text(1,e["event_id"]).text(2,frame.live_id()); bind_body(ins,3,e.dump()); ins.row();
                if(sqlite3_changes(db)==0) continue;
                const auto seq=sqlite3_last_insert_rowid(db);
                analytics_project(seq,frame.live_id(),e);
                save_presentation_unlocked(e,presentation);
                Statement view(db,"INSERT INTO message_views(live_id,display_id,last_seq,body) VALUES(?,?,?,?) ON CONFLICT(live_id,display_id) DO UPDATE SET last_seq=excluded.last_seq,body=excluded.body");
                view.text(1,frame.live_id()).text(2,display_id).num(3,seq).text(4,presentation.dump()).row();
                Statement visibility(db,"UPDATE message_archive SET visible=CASE merged WHEN 0 THEN ? ELSE ? END WHERE merged IN (0,1) AND seq=?");
                visibility.num(1,feed_visible(e)).num(2,feed_visible(presentation)).num(3,seq).row();
                if(gift_delta>0) {
                    Statement quantity(db,"INSERT INTO gift_totals(live_id,quantity) VALUES(?,?) ON CONFLICT(live_id) DO UPDATE SET quantity=gift_totals.quantity+excluded.quantity");
                    quantity.text(1,frame.live_id()).num(2,gift_delta).row();
                }
                Statement stats(db,"UPDATE rooms SET total=total+?,chat=chat+?,gift=gift+?,enter_count=enter_count+?,likes=likes+?,online=CASE WHEN ?>=0 THEN ? ELSE online END,updated_at=? WHERE live_id=?");
                auto online=type=="online_count"&&!replay?e.value("online_count",int64_t(0)):int64_t(-1);
                stats.num(1,new_display).num(2,type=="chat").num(3,type=="gift"&&new_display).num(4,type=="enter").num(5,type=="like"?e.value("like_count",int64_t(1)):0).num(6,online).num(7,online).num(8,now_ms()).text(9,frame.live_id()).row();
                if(!replay) {
                    const auto at=session_event_time(e);
                    if(session_end_signal(e)) { session_end_unlocked(frame.live_id(),at,"control_message"); }
                    else {
                        const auto session=session_activity_unlocked(frame.live_id(),frame.room_id(),at,"activity");
                        if(type=="online_count")session_peak_unlocked(session,e.value("online_count",int64_t(0)));
                    }
                }
            }
            int index=0;
            for(const auto& error:replay?json::array():errors) {
                Statement q(db,"INSERT OR IGNORE INTO quarantine VALUES(?,?,?,?,?)");
                q.text(1,frame.frame_id()+":"+std::to_string(index++)).text(2,frame.frame_id()).text(3,error.get<std::string>()).blob(4,raw).num(5,now_ms()).row();
            }
            if(replay && errors.empty()) {
                Statement resolved(db,"INSERT OR IGNORE INTO quarantine_resolutions SELECT id,? FROM quarantine WHERE frame_id=?");resolved.num(1,now_ms()).text(2,frame.frame_id()).row();
            }
            Statement q(db,"INSERT OR IGNORE INTO receipts VALUES(?,?,?)"); q.text(1,frame.frame_id()).text(2,hash).num(3,now_ms()).row();
            exec("COMMIT");
        } catch(...) { exec("ROLLBACK"); throw; }
    }
};

#include "event_parser.inc"
#include "quarantine_replay.inc"
#include "detail_redecode.inc"
#include "gift_fact_repair.inc"
#include "gift_group_repair.inc"

// Background maintenance: re-encode legacy plain bodies in small batches, then
// run queued VACUUMs. Each batch is one short mutex hold so collection and
// queries are paced, not starved.
static void maintenance_loop(Store& store) {
    auto setting=[](const char* key,int fallback,int minimum,int maximum) {
        try {
            const auto raw=env(key,std::to_string(fallback).c_str());size_t end=0;
            const auto value=std::stoi(raw,&end);
            if(end==raw.size() && value>=minimum && value<=maximum)return value;
        } catch(const std::exception&) {}
        std::cerr<<"[maintenance] Invalid "<<key<<"; using "<<fallback<<std::endl;
        return fallback;
    };
    const auto rows=setting("COMPRESSION_BATCH_ROWS",200,1,10000);
    const auto pause=setting("COMPRESSION_BATCH_PAUSE_MS",50,0,60000);
    while(running) {
        try {
            store.refresh_archive_index(200);
            if(compression_enabled() && store.compress_batch(rows)) {
                std::this_thread::sleep_for(std::chrono::milliseconds(pause));
                continue;
            }
            if(vacuum_requested.load()) {
                std::cerr<<"[maintenance] Compacting database; collection and queries pause until it finishes"<<std::endl;
                store.vacuum();
                std::cerr<<"[maintenance] Database compaction finished"<<std::endl;
                continue;
            }
        } catch(const std::exception& e) { std::cerr<<"[maintenance] "<<e.what()<<'\n'; }
        std::this_thread::sleep_for(std::chrono::milliseconds(200));
    }
}

static void ingest_body(Store& store,const std::string& body,bool dead=false) {
pipeline::RawFrameEnvelope frame; json events=json::array(), errors=json::array();
try {
    if(body.size()>8*1024*1024 || !frame.ParseFromString(body)) throw std::runtime_error("invalid or oversized envelope");
    if(frame.schema_version()!=1 || frame.frame_id().empty() || frame.live_id().empty()) throw std::runtime_error("unsupported or incomplete envelope");
    if(digest(frame.payload())!=frame.payload_sha256()) throw std::runtime_error("payload checksum mismatch");
    if(dead) {
        errors.push_back("broker delivery limit reached");
        auto failed=observed_event(frame.frame_id()+":frame-error","FrameDecodeError",frame.payload(),frame.received_at_ms());
        failed["type"]="parse_error";failed["parse_status"]="failed";failed["content"]="消息重试次数超限";failed["_details"]["error"]="broker delivery limit reached";events.push_back(failed);
    }
    else { auto parsed=parse(frame); events=parsed.first; errors=parsed.second; }
} catch(const std::exception& e) {
    errors.push_back(e.what()); frame.set_kind("quarantine");
    if(frame.frame_id().empty()) frame.set_frame_id(digest(body));
    if(!frame.live_id().empty()) {
        auto failed=observed_event(frame.frame_id()+":frame-error","FrameDecodeError",frame.payload(),frame.received_at_ms());
        failed["type"]="parse_error";failed["parse_status"]="failed";failed["content"]="原始帧解析失败";failed["_details"]["error"]=e.what();events.push_back(failed);
    }
}
store.commit(frame,body,events,errors);
}

#ifndef PIPELINE_PORTABLE
class Cache {
    std::mutex mutex; redisContext* connection=nullptr;
    int64_t retry_at=0;
    bool connect() {
        if(connection && !connection->err) return true;
        if(connection) { redisFree(connection); connection=nullptr; }
        if(now_ms()<retry_at) return false;
        timeval timeout{0,100000}; connection=redisConnectWithTimeout(env("REDIS_HOST","redis").c_str(),6379,timeout);
        if(!connection || connection->err) { retry_at=now_ms()+3000; return false; }
        redisSetTimeout(connection,timeout); return true;
    }
public:
    ~Cache() { if(connection) redisFree(connection); }
    bool healthy() { std::lock_guard<std::mutex> g(mutex); if(!connect()) return false; auto reply=(redisReply*)redisCommand(connection,"PING"); bool ok=reply&&reply->type==REDIS_REPLY_STATUS; if(reply)freeReplyObject(reply); return ok; }
    json stats(Store& store,const std::string& live) {
        std::lock_guard<std::mutex> g(mutex); const auto key="dy:cache:stats:"+live;
        if(connect()) {
            auto r=(redisReply*)redisCommand(connection,"GET %b",key.data(),key.size());
            if(r) { if(r->type==REDIS_REPLY_STRING) { auto v=json::parse(std::string(r->str,r->len),nullptr,false); freeReplyObject(r); if(!v.is_discarded())return v; } else freeReplyObject(r); }
        }
        auto result=store.stats(live);
        if(connect()) { auto payload=result.dump(); auto r=(redisReply*)redisCommand(connection,"SET %b %b EX 2",key.data(),key.size(),payload.data(),payload.size()); if(r)freeReplyObject(r); }
        return result;
    }
};

static void rpc(amqp_connection_state_t c) { auto reply=amqp_get_rpc_reply(c); if(reply.reply_type!=AMQP_RESPONSE_NORMAL) throw std::runtime_error("AMQP channel operation failed"); }
static void consume(Store& store,bool dead) {
    while(running) {
        auto conn=amqp_new_connection();
        try {
            auto socket=amqp_tcp_socket_new(conn); timeval connect_timeout{3,0};
            if(amqp_socket_open_noblock(socket,env("RABBITMQ_HOST","rabbitmq").c_str(),5672,&connect_timeout)!=AMQP_STATUS_OK) throw std::runtime_error("AMQP broker unavailable");
            auto login=amqp_login(conn,env("RABBITMQ_VHOST","douyin").c_str(),0,131072,30,AMQP_SASL_METHOD_PLAIN,env("RABBITMQ_USER","douyin").c_str(),env("RABBITMQ_PASSWORD","local-demo-password").c_str());
            if(login.reply_type!=AMQP_RESPONSE_NORMAL) throw std::runtime_error("AMQP login failed");
            amqp_channel_open(conn,1); rpc(conn); amqp_basic_qos(conn,1,0,8,0); rpc(conn);
            amqp_basic_consume(conn,1,amqp_cstring_bytes(dead?"dy.dead.v1.p0":"dy.raw.v1.p0"),amqp_empty_bytes,0,0,0,amqp_empty_table); rpc(conn);
            if(!dead) mq_ready=true;
            while(running) {
                amqp_maybe_release_buffers(conn); amqp_envelope_t delivery; timeval timeout{1,0};
                auto reply=amqp_consume_message(conn,&delivery,&timeout,0);
                if(reply.reply_type==AMQP_RESPONSE_LIBRARY_EXCEPTION && reply.library_error==AMQP_STATUS_TIMEOUT) continue;
                if(reply.reply_type!=AMQP_RESPONSE_NORMAL) throw std::runtime_error("AMQP connection interrupted");
                try {
                    ingest_body(store,bytes(delivery.message.body),dead);
                    if(amqp_basic_ack(conn,1,delivery.delivery_tag,0)!=AMQP_STATUS_OK) throw std::runtime_error("AMQP ack failed");
                } catch(...) { amqp_destroy_envelope(&delivery); throw; }
                amqp_destroy_envelope(&delivery);
            }
        } catch(const std::exception& e) { if(!dead)mq_ready=false; std::cerr << "[consumer] " << e.what() << "; retrying\n"; }
        amqp_destroy_connection(conn);
        for(int i=0;i<20&&running;i++) std::this_thread::sleep_for(std::chrono::milliseconds(100));
    }
}

#else
class Cache {
public:
    bool healthy() { return true; }
    json stats(Store& store,const std::string& live) { return store.stats(live); }
};
#endif

// The committed event journal is also a durable outbox. Each WS session reads
// it by cursor, so no database-to-memory handoff can lose a committed event.
class WsSession: public std::enable_shared_from_this<WsSession> {
    websocket::stream<beast::tcp_stream> ws;
    beast::flat_buffer input; net::steady_timer timer;
    Store& store; std::map<std::string,int64_t> subscriptions;
    std::deque<std::string> outgoing; size_t queued_bytes=0; bool stopped=false;
    void stop() { if(stopped)return; stopped=true; timer.cancel(); beast::error_code ec; beast::get_lowest_layer(ws).socket().close(ec); }
    void enqueue(const json& msg) {
        auto payload=msg.dump(); if(queued_bytes+payload.size()>2*1024*1024){stop();return;}
        bool idle=outgoing.empty(); queued_bytes+=payload.size(); outgoing.push_back(std::move(payload)); if(idle)write();
    }
    void write() {
        if(stopped)return; ws.text(true);
        ws.async_write(net::buffer(outgoing.front()),[self=shared_from_this()](beast::error_code ec,size_t){
            if(ec){self->stop();return;} self->queued_bytes-=self->outgoing.front().size(); self->outgoing.pop_front(); if(!self->outgoing.empty())self->write();
        });
    }
    void read() {
        ws.async_read(input,[self=shared_from_this()](beast::error_code ec,size_t){
            if(ec){self->stop();return;}
            try {
                auto command=json::parse(beast::buffers_to_string(self->input.data()));
                auto room=command.value("live_id",""); auto action=command.value("action","");
                if(action=="subscribe" && !room.empty() && room.size()<80 && self->subscriptions.size()<32) {
                    auto cursor=std::stoll(command.value("after_seq","0")); if(cursor<0)throw std::runtime_error("invalid cursor");
                    self->subscriptions[room]=cursor; self->enqueue({{"type","subscribed"},{"live_id",room}});
                } else if(action=="unsubscribe") self->subscriptions.erase(room);
            } catch(...) { self->enqueue({{"type","error"},{"message","Invalid subscription"}}); }
            self->input.consume(self->input.size()); if(!self->stopped)self->read();
        });
    }
    void poll() {
        timer.expires_after(std::chrono::milliseconds(150));
        timer.async_wait([self=shared_from_this()](beast::error_code ec){
            if(ec||self->stopped)return;
            try { for(auto& [room,cursor]:self->subscriptions) {
                auto batch=self->store.frontend_batch(room,cursor);
                auto next=std::stoll(batch.at("through_seq").get<std::string>());
                if(next==cursor)continue;
                batch["v"]=2;batch["type"]="event_batch";batch["live_id"]=room;
                self->enqueue(batch); cursor=next;
            }} catch(const std::exception&){self->stop();return;}
            if(!self->stopped)self->poll();
        });
    }
public:
    WsSession(tcp::socket socket,Store& s):ws(std::move(socket)),timer(ws.get_executor()),store(s){}
    void start() {
        ws.set_option(websocket::stream_base::timeout::suggested(beast::role_type::server)); ws.read_message_max(8192);
        ws.async_accept([self=shared_from_this()](beast::error_code ec){if(ec){self->stop();return;} self->read();self->poll();});
    }
};
class WsListener {
    tcp::acceptor acceptor; Store& store;
    void accept() { acceptor.async_accept([this](beast::error_code ec,tcp::socket socket){if(!ec)std::make_shared<WsSession>(std::move(socket),store)->start();if(acceptor.is_open())accept();}); }
public:
    WsListener(net::io_context& io,Store& s):acceptor(io,tcp::endpoint(net::ip::make_address(env("BIND_HOST","0.0.0.0")),std::stoi(env("WS_PORT","8081")))),store(s){accept();}
};

int main(int argc, char** argv) {
    try {
        const auto options=read_startup_options(std::vector<std::string>(argv+1,argv+argc));
        if(!options.command.empty()) {
            if(options.command=="--redecode-details"){const auto report=redecode_details(options.apply);std::cout<<report.dump(2)<<std::endl;return report["failed"].get<int>()?2:0;}
            if(options.command=="--repair-gift-facts"){const auto report=repair_gift_facts(options.apply);std::cout<<report.dump(2)<<std::endl;return report["failed"].get<int>()?2:0;}
            if(options.command=="--repair-gift-groups"){const auto report=repair_gift_groups(options.apply);std::cout<<report.dump(2)<<std::endl;return report["failed"].get<int>()?2:0;}
            return replay_quarantine(options.apply);
        }
        Store store(true); Cache cache; httplib::Server http;
        http.new_task_queue=[] { return new httplib::ThreadPool(4); };
        http.set_payload_max_length(9*1024*1024); http.set_read_timeout(5); http.set_write_timeout(5);
        http.set_exception_handler([](const httplib::Request&,httplib::Response& res,std::exception_ptr){res.status=500;res.set_content("{\"error\":\"Request failed\"}","application/json");});
        auto send=[](httplib::Response& res,const json& data){res.set_content(data.dump(),"application/json");};
        http.set_pre_routing_handler([&](const httplib::Request& req,httplib::Response& res){
            if((!startup_ready.load() || vacuum_running.load()) && req.path!="/health/live" && req.path!="/api/maintenance/status") {
                res.status=503;res.set_header("Retry-After","2");send(res,{{"error","数据库正在维护，请稍后重试"}});
                return httplib::Server::HandlerResponse::Handled;
            }
            return httplib::Server::HandlerResponse::Unhandled;
        });
        auto internal=[&](const httplib::Request& req,httplib::Response& res){if(req.get_header_value("X-Internal-Token")!=env("INTERNAL_TOKEN","local-collector-token")){res.status=401;return false;}return true;};
        http.Get("/health/live",[&](const httplib::Request&,httplib::Response& res){send(res,{{"status",startup_ready.load()?"ok":indexing_archive.load()?"indexing":vacuum_running.load()?"maintenance":"starting"}});});
        http.Get("/api/health",[&](const httplib::Request&,httplib::Response& res){auto o=store.overview();o["redis"]=cache.healthy();o["debug_mode"]=options.debug;o["version"]=PIPELINE_VERSION;
#ifdef PIPELINE_PORTABLE
            o["transport"]="local";o["cache_backend"]="sqlite";o["pipeline"]="Local spool → C++ Protobuf → SQLite → C++ WebSocket";
#endif
            send(res,o);});
        http.Get("/api/rooms",[&](const httplib::Request&,httplib::Response& res){send(res,store.rooms());});
        http.Get("/api/messages/search",[&](const httplib::Request& req,httplib::Response& res){
            try {send(res,store.search_messages(read_message_search(req)));}
            catch(const std::invalid_argument& e){res.status=400;send(res,{{"error",e.what()}});}
        });
        http.Get("/api/analytics/chat-ranking",[&](const httplib::Request& req,httplib::Response& res){
            try {send(res,store.analytics_ranking(read_analytics_query(req),false));}
            catch(const std::invalid_argument& e){res.status=400;send(res,{{"error",e.what()}});}
        });
        http.Get("/api/analytics/gift-ranking",[&](const httplib::Request& req,httplib::Response& res){
            try {send(res,store.analytics_ranking(read_analytics_query(req),true));}
            catch(const std::invalid_argument& e){res.status=400;send(res,{{"error",e.what()}});}
        });
        http.Get(R"(/api/analytics/users/([0-9]{1,32})/summary)",[&](const httplib::Request& req,httplib::Response& res){
            try {send(res,store.analytics_user_summary(read_analytics_query(req),req.matches[1].str()));}
            catch(const std::invalid_argument& e){res.status=400;send(res,{{"error",e.what()}});}
        });
        http.Get(R"(/api/analytics/users/([0-9]{1,32})/rooms)",[&](const httplib::Request& req,httplib::Response& res){
            try {send(res,store.analytics_user_rooms(read_analytics_query(req),req.matches[1].str()));}
            catch(const std::invalid_argument& e){res.status=400;send(res,{{"error",e.what()}});}
        });
        http.Get("/api/messages/detail",[&](const httplib::Request& req,httplib::Response& res){
            const auto id=req.get_param_value("event_id");if(id.empty()||id.size()>2048){res.status=400;send(res,{{"error","无效的消息 ID"}});return;}
            auto detail=store.message_detail(id);if(detail.is_null()){res.status=404;send(res,{{"error","记录不存在"}});return;}send(res,message_detail_response(std::move(detail),options.debug));
        });
        http.Get("/api/messages/methods",[&](const httplib::Request& req,httplib::Response& res){send(res,store.message_methods(req.get_param_value("room")));});
        const auto room_route = std::string("/api/rooms/(") + room_id_pattern + ")";
        http.Post("/api/rooms",[&](const httplib::Request& req,httplib::Response& res){
            auto data=json::parse(req.body,nullptr,false); if(data.is_discarded()){res.status=400;send(res,{{"error","Invalid JSON"}});return;}
            auto live=data.value("live_id",""); auto source=live=="demo"?"demo":"douyin";
            if(!valid_room_id(live)){res.status=400;send(res,{{"error","直播间号格式不正确"}});return;}
            store.target(live,source,true);res.status=202;send(res,{{"live_id",live},{"status","connecting"}});
        });
        http.Delete(room_route,[&](const httplib::Request& req,httplib::Response& res){auto live=req.matches[1].str();store.target(live,live=="demo"?"demo":"douyin",false);send(res,{{"status","stopped"}});});
        http.Post(room_route + "/remove",[&](const httplib::Request& req,httplib::Response& res){
            const auto live=req.matches[1].str();
            if(!store.remove_target(live)){res.status=404;send(res,{{"error","直播间不存在"}});return;}
            send(res,{{"live_id",live},{"status","removed"}});
        });
        http.Get(room_route + "/snapshot",[&](const httplib::Request& req,httplib::Response& res){send(res,store.snapshot(req.matches[1].str()));});
        http.Get(room_route + "/stats",[&](const httplib::Request& req,httplib::Response& res){send(res,cache.stats(store,req.matches[1].str()));});
        http.Get(room_route + "/sessions",[&](const httplib::Request& req,httplib::Response& res){
            try {send(res,store.sessions(req.matches[1].str(),Store::read_session_query(req)));}
            catch(const std::invalid_argument& e){res.status=400;send(res,{{"error",e.what()}});}
        });
        http.Get(room_route + "/events",[&](const httplib::Request& req,httplib::Response& res){
            try {auto after=std::stoll(req.has_param("after_seq")?req.get_param_value("after_seq"):"0");if(after<0)throw std::invalid_argument("Invalid cursor");send(res,store.frontend_batch(req.matches[1].str(),after));}catch(...){res.status=400;send(res,{{"error","Invalid cursor"}});}
        });
        http.Get("/internal/targets",[&](const httplib::Request& req,httplib::Response& res){if(internal(req,res))send(res,store.rooms());});
        http.Get("/api/maintenance/status",[&](const httplib::Request&,httplib::Response& res){send(res,store.maintenance_status());});
        http.Post("/api/maintenance/compact",[&](const httplib::Request&,httplib::Response& res){
            const auto result=store.request_compact();
            if(result==2){res.status=400;send(res,{{"error","磁盘剩余空间不足，无法整理数据库"}});return;}
            if(result==1){res.status=409;send(res,{{"error","数据库正在整理或已有整理任务待执行"}});return;}
            res.status=202;send(res,{{"queued",true},{"warning","整理期间采集与查询将暂停"}});
        });
        http.Post("/internal/receipts",[&](const httplib::Request& req,httplib::Response& res){if(!internal(req,res))return;auto ids=json::parse(req.body);if(!ids.is_array()||ids.size()>256){res.status=400;return;}send(res,store.receipts(ids));});
        http.Post("/internal/heartbeat",[&](const httplib::Request& req,httplib::Response& res){if(!internal(req,res))return;store.heartbeat(json::parse(req.body));send(res,{{"ok",true}});});
#ifdef PIPELINE_PORTABLE
        mq_ready=true;
        http.Post("/internal/ingest",[&](const httplib::Request& req,httplib::Response& res){
            if(!internal(req,res))return;
            if(req.body.size()>9*1024*1024){res.status=413;return;}
            ingest_body(store,req.body);send(res,{{"committed",true}});
        });
        http.Post("/internal/ingest/batch",[&](const httplib::Request& req,httplib::Response& res){
            if(!internal(req,res))return;
            if(req.body.size()>32*1024*1024){res.status=413;return;}
            pipeline::RawFrameBatch batch;
            if(!batch.ParseFromString(req.body) || batch.envelopes_size()>256){res.status=400;send(res,{{"error","invalid batch"}});return;}
            for(const auto& envelope:batch.envelopes()) ingest_body(store,envelope);
            send(res,{{"committed",true},{"count",batch.envelopes_size()}});
        });
#endif
        net::io_context io; WsListener listener(io,store); net::signal_set signals(io,SIGINT,SIGTERM);
        signals.async_wait([&](beast::error_code,int){running=false;http.stop();io.stop();});
        if(!http.bind_to_port(env("BIND_HOST","0.0.0.0"),std::stoi(env("HTTP_PORT","8080"))))throw std::runtime_error("HTTP port unavailable");
        std::thread api([&]{http.listen_after_bind();});
        try {
            indexing_archive=true;
            store.initialize_archive_index();
            indexing_archive=false;
        } catch(...) { http.stop(); api.join(); throw; }
        try { store.startup_vacuum_if_pending(); }
        catch(const std::exception& error) { std::cerr<<"[maintenance] Startup compaction postponed: "<<error.what()<<std::endl; }
        startup_ready=true;
        std::thread maintenance([&]{maintenance_loop(store);});
#ifndef PIPELINE_PORTABLE
        std::thread worker([&]{consume(store,false);}); std::thread dead([&]{consume(store,true);});
#endif
        std::cout << "C++ pipeline ready: HTTP 8080, WebSocket 8081; debug=" << (options.debug?"on":"off") << std::endl;
        io.run(); running=false;http.stop();api.join();maintenance.join();
#ifndef PIPELINE_PORTABLE
        worker.join();dead.join();
#endif
    } catch(const std::exception& e) {std::cerr<<e.what()<<std::endl;return 1;}
    return 0;
}
