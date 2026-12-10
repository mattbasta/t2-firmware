/*
 * Tessel 2 runtime — operating system queries.
 *
 * What node:os asks the machine: who it is, how much memory it has, what its
 * network interfaces are. txiki has most of these, on the internal namespace
 * that DEPENDENCIES.md puts out of bounds, so they are bound here directly
 * over libuv — which is where txiki gets them too.
 *
 * Everything returns plain data. The shaping into Node's objects (grouping
 * interfaces by name, computing CIDR strings, the constants tree) is in
 * runtime/js/node/os.js.
 *
 * SPDX-License-Identifier: MIT
 */

#include "t2.h"

#include <stdio.h>
#include <string.h>
#include <uv.h>

static JSValue t2_os_uname(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    uv_utsname_t info;
    int r = uv_os_uname(&info);

    if (r != 0) {
        return t2_throw_uv(ctx, r, "uname", NULL);
    }

    JSValue obj = JS_NewObject(ctx);

    JS_SetPropertyStr(ctx, obj, "sysname", JS_NewString(ctx, info.sysname));
    JS_SetPropertyStr(ctx, obj, "release", JS_NewString(ctx, info.release));
    JS_SetPropertyStr(ctx, obj, "version", JS_NewString(ctx, info.version));
    JS_SetPropertyStr(ctx, obj, "machine", JS_NewString(ctx, info.machine));

    return obj;
}

/* The three "give me a string" calls share a shape: a buffer, a size, a status. */
typedef int (*t2_os_string_fn)(char *buffer, size_t *size);

static JSValue t2_os_string(JSContext *ctx, t2_os_string_fn fn, const char *syscall) {
    char buf[4096];
    size_t size = sizeof(buf);
    int r = fn(buf, &size);

    if (r != 0) {
        return t2_throw_uv(ctx, r, syscall, NULL);
    }

    return JS_NewStringLen(ctx, buf, size);
}

static JSValue t2_os_hostname(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    return t2_os_string(ctx, uv_os_gethostname, "gethostname");
}

static JSValue t2_os_homedir(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    return t2_os_string(ctx, uv_os_homedir, "homedir");
}

static JSValue t2_os_uptime(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    double uptime;
    int r = uv_uptime(&uptime);

    if (r != 0) {
        return t2_throw_uv(ctx, r, "uptime", NULL);
    }

    return JS_NewFloat64(ctx, uptime);
}

static JSValue t2_os_loadavg(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    double avg[3];
    JSValue arr = JS_NewArray(ctx);

    uv_loadavg(avg);

    for (int i = 0; i < 3; i++) {
        JS_SetPropertyUint32(ctx, arr, i, JS_NewFloat64(ctx, avg[i]));
    }

    return arr;
}

/* memory() -> { total, free, rss }. rss is this process, for process.memoryUsage. */
static JSValue t2_os_memory(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    JSValue obj = JS_NewObject(ctx);
    size_t rss = 0;
    JSMemoryUsage usage;

    uv_resident_set_memory(&rss);
    JS_ComputeMemoryUsage(JS_GetRuntime(ctx), &usage);

    JS_SetPropertyStr(ctx, obj, "total", JS_NewFloat64(ctx, (double) uv_get_total_memory()));
    JS_SetPropertyStr(ctx, obj, "free", JS_NewFloat64(ctx, (double) uv_get_free_memory()));
    JS_SetPropertyStr(ctx, obj, "rss", JS_NewFloat64(ctx, (double) rss));
    JS_SetPropertyStr(ctx, obj, "heapTotal", JS_NewFloat64(ctx, (double) usage.malloc_size));
    JS_SetPropertyStr(ctx, obj, "heapUsed", JS_NewFloat64(ctx, (double) usage.memory_used_size));

    return obj;
}

static JSValue t2_os_cpus(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    uv_cpu_info_t *infos;
    int count;
    int r = uv_cpu_info(&infos, &count);

    if (r != 0) {
        return t2_throw_uv(ctx, r, "cpu_info", NULL);
    }

    JSValue arr = JS_NewArray(ctx);

    for (int i = 0; i < count; i++) {
        JSValue cpu = JS_NewObject(ctx);
        JSValue times = JS_NewObject(ctx);

        JS_SetPropertyStr(ctx, times, "user", JS_NewFloat64(ctx, (double) infos[i].cpu_times.user));
        JS_SetPropertyStr(ctx, times, "nice", JS_NewFloat64(ctx, (double) infos[i].cpu_times.nice));
        JS_SetPropertyStr(ctx, times, "sys", JS_NewFloat64(ctx, (double) infos[i].cpu_times.sys));
        JS_SetPropertyStr(ctx, times, "idle", JS_NewFloat64(ctx, (double) infos[i].cpu_times.idle));
        JS_SetPropertyStr(ctx, times, "irq", JS_NewFloat64(ctx, (double) infos[i].cpu_times.irq));

        JS_SetPropertyStr(ctx, cpu, "model", JS_NewString(ctx, infos[i].model ? infos[i].model : ""));
        JS_SetPropertyStr(ctx, cpu, "speed", JS_NewInt32(ctx, infos[i].speed));
        JS_SetPropertyStr(ctx, cpu, "times", times);
        JS_SetPropertyUint32(ctx, arr, i, cpu);
    }

    uv_free_cpu_info(infos, count);

    return arr;
}

static JSValue t2_os_address(JSContext *ctx, const struct sockaddr *addr) {
    char ip[INET6_ADDRSTRLEN + 1] = { 0 };

    if (addr->sa_family == AF_INET) {
        uv_ip4_name((const struct sockaddr_in *) addr, ip, sizeof(ip) - 1);
    } else if (addr->sa_family == AF_INET6) {
        uv_ip6_name((const struct sockaddr_in6 *) addr, ip, sizeof(ip) - 1);
    }

    return JS_NewString(ctx, ip);
}

/* interfaces() -> a flat list, one entry per address. */
static JSValue t2_os_interfaces(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    uv_interface_address_t *infos;
    int count;
    int r = uv_interface_addresses(&infos, &count);

    if (r != 0) {
        return t2_throw_uv(ctx, r, "interface_addresses", NULL);
    }

    JSValue arr = JS_NewArray(ctx);

    for (int i = 0; i < count; i++) {
        JSValue item = JS_NewObject(ctx);
        const unsigned char *mac = (const unsigned char *) infos[i].phys_addr;
        char mac_text[18];
        int is_v6 = infos[i].address.address4.sin_family == AF_INET6;

        snprintf(mac_text, sizeof(mac_text), "%02x:%02x:%02x:%02x:%02x:%02x", mac[0], mac[1], mac[2], mac[3], mac[4],
                 mac[5]);

        JS_SetPropertyStr(ctx, item, "name", JS_NewString(ctx, infos[i].name));
        JS_SetPropertyStr(ctx, item, "address", t2_os_address(ctx, (const struct sockaddr *) &infos[i].address));
        JS_SetPropertyStr(ctx, item, "netmask", t2_os_address(ctx, (const struct sockaddr *) &infos[i].netmask));
        JS_SetPropertyStr(ctx, item, "family", JS_NewString(ctx, is_v6 ? "IPv6" : "IPv4"));
        JS_SetPropertyStr(ctx, item, "mac", JS_NewString(ctx, mac_text));
        JS_SetPropertyStr(ctx, item, "internal", JS_NewBool(ctx, infos[i].is_internal));

        if (is_v6) {
            JS_SetPropertyStr(ctx, item, "scopeid", JS_NewInt64(ctx, infos[i].address.address6.sin6_scope_id));
        }

        JS_SetPropertyUint32(ctx, arr, i, item);
    }

    uv_free_interface_addresses(infos, count);

    return arr;
}

static JSValue t2_os_user(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    uv_passwd_t pwd;
    int r = uv_os_get_passwd(&pwd);

    if (r != 0) {
        return t2_throw_uv(ctx, r, "uv_os_get_passwd", NULL);
    }

    JSValue obj = JS_NewObject(ctx);

    JS_SetPropertyStr(ctx, obj, "uid", JS_NewInt64(ctx, (int64_t) pwd.uid));
    JS_SetPropertyStr(ctx, obj, "gid", JS_NewInt64(ctx, (int64_t) pwd.gid));
    JS_SetPropertyStr(ctx, obj, "username", JS_NewString(ctx, pwd.username ? pwd.username : ""));
    JS_SetPropertyStr(ctx, obj, "homedir", JS_NewString(ctx, pwd.homedir ? pwd.homedir : ""));
    JS_SetPropertyStr(ctx, obj, "shell", pwd.shell ? JS_NewString(ctx, pwd.shell) : JS_NULL);

    uv_os_free_passwd(&pwd);

    return obj;
}

static JSValue t2_os_parallelism(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    return JS_NewInt32(ctx, (int32_t) uv_available_parallelism());
}

/* priority(pid) -> nice value; priority(pid, value) sets it. */
static JSValue t2_os_priority(JSContext *ctx, JSValue this_val, int argc, JSValue *argv) {
    int32_t pid, priority;

    if (JS_ToInt32(ctx, &pid, argv[0])) {
        return JS_EXCEPTION;
    }

    if (JS_IsUndefined(argv[1])) {
        int r = uv_os_getpriority(pid, &priority);

        if (r != 0) {
            return t2_throw_uv(ctx, r, "uv_os_getpriority", NULL);
        }

        return JS_NewInt32(ctx, priority);
    }

    if (JS_ToInt32(ctx, &priority, argv[1])) {
        return JS_EXCEPTION;
    }

    int r = uv_os_setpriority(pid, priority);

    if (r != 0) {
        return t2_throw_uv(ctx, r, "uv_os_setpriority", NULL);
    }

    return JS_UNDEFINED;
}

void t2_register_os(JSContext *ctx, JSValue natives) {
    JSValue os = JS_NewObjectProto(ctx, JS_NULL);

#define T2_FN(name, fn, arity) JS_SetPropertyStr(ctx, os, name, JS_NewCFunction(ctx, fn, name, arity))

    T2_FN("uname", t2_os_uname, 0);
    T2_FN("hostname", t2_os_hostname, 0);
    T2_FN("homedir", t2_os_homedir, 0);
    T2_FN("uptime", t2_os_uptime, 0);
    T2_FN("loadavg", t2_os_loadavg, 0);
    T2_FN("memory", t2_os_memory, 0);
    T2_FN("cpus", t2_os_cpus, 0);
    T2_FN("interfaces", t2_os_interfaces, 0);
    T2_FN("user", t2_os_user, 0);
    T2_FN("parallelism", t2_os_parallelism, 0);
    T2_FN("priority", t2_os_priority, 2);

#undef T2_FN

    JS_SetPropertyStr(ctx, natives, "os", os);
}
