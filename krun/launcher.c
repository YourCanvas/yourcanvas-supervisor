#include <errno.h>
#include <fcntl.h>
#include <getopt.h>
#include <libkrun.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>

#define API_PORT 5000
#define CONTROL_PORT 5001
#define STOP_LIMIT 90
#define MAX_LIST 32
#define GUEST_LINUX_RLIMIT_NOFILE "7"

static const char *control_path;

static void die(const char *what, int err) {
  fprintf(stderr, "yce-machine-launch: %s failed: %d (%s)\n", what, err, strerror(-err));
  exit(1);
}

static void usage(const char *why) {
  fprintf(stderr, "yce-machine-launch: %s\nsee the comment at the top of launcher.c for the options\n", why);
  exit(2);
}

static void *limit(void *arg) {
  (void)arg;
  sleep(STOP_LIMIT);
  fprintf(stderr, "yce-machine-launch: the guest did not stop in %d seconds; ending it\n", STOP_LIMIT);
  _exit(124);
  return NULL;
}

static void request_stop(const char *why) {
  static atomic_bool asked = false;
  if (atomic_exchange(&asked, true)) return;
  fprintf(stderr, "yce-machine-launch: %s; asking the guest to stop\n", why);
  pthread_t t;
  pthread_create(&t, NULL, limit, NULL);
  struct sockaddr_un a = {.sun_family = AF_UNIX};
  strncpy(a.sun_path, control_path, sizeof a.sun_path - 1);
  for (int i = 0; i < 50; i++) {
    int s = socket(AF_UNIX, SOCK_STREAM, 0);
    if (s >= 0 && connect(s, (struct sockaddr *)&a, sizeof a) == 0) {
      const char *line = "stop\n";
      if (write(s, line, strlen(line)) == (ssize_t)strlen(line)) {
        char b[64];
        while (read(s, b, sizeof b) > 0) {}
        close(s);
        return;
      }
    }
    if (s >= 0) close(s);
    usleep(200000);
  }
  fprintf(stderr, "yce-machine-launch: the control port did not answer; ending the guest now\n");
  _exit(1);
}

static void *wait_signal(void *arg) {
  sigset_t *set = arg;
  int sig;
  for (;;) {
    if (sigwait(set, &sig) == 0) request_stop(sig == SIGTERM ? "TERM" : sig == SIGINT ? "INT" : "HUP");
  }
  return NULL;
}

static void *watch_stdin(void *arg) {
  (void)arg;
  char b[64];
  for (;;) {
    ssize_t n = read(0, b, sizeof b);
    if (n == 0 || (n < 0 && errno != EINTR)) break;
  }
  request_stop("stdin ended");
  return NULL;
}

int main(int argc, char **argv) {
  const char *root = NULL, *data = NULL, *engine = NULL, *api = NULL, *console = NULL, *net = NULL, *out = NULL;
  const char *envs[MAX_LIST + 2] = {0};
  char *services[MAX_LIST] = {0};
  int nenvs = 0, nservices = 0, cpus = 0, mem = 0, opt;
  bool stdin_watch = false;
  static struct option opts[] = {
      {"root", required_argument, 0, 'r'},    {"data", required_argument, 0, 'd'},
      {"engine", required_argument, 0, 'E'},
      {"api", required_argument, 0, 'a'},     {"control", required_argument, 0, 'k'},
      {"console", required_argument, 0, 'o'}, {"cpus", required_argument, 0, 'c'},
      {"memory", required_argument, 0, 'm'},  {"net", required_argument, 0, 'n'},
      {"out", required_argument, 0, 'O'},
      {"host-service", required_argument, 0, 'h'}, {"env", required_argument, 0, 'e'},
      {"watch-stdin", no_argument, 0, 'w'},
      {0, 0, 0, 0}};
  while ((opt = getopt_long(argc, argv, "", opts, NULL)) != -1) {
    switch (opt) {
      case 'r': root = optarg; break;
      case 'd': data = optarg; break;
      case 'E': engine = optarg; break;
      case 'a': api = optarg; break;
      case 'k': control_path = optarg; break;
      case 'o': console = optarg; break;
      case 'c': cpus = atoi(optarg); break;
      case 'm': mem = atoi(optarg); break;
      case 'n': net = optarg; break;
      case 'O': out = optarg; break;
      case 'h': if (nservices == MAX_LIST) usage("too many --host-service"); services[nservices++] = optarg; break;
      case 'e': if (nenvs == MAX_LIST) usage("too many --env"); envs[nenvs++] = optarg; break;
      case 'w': stdin_watch = true; break;
      default: usage("unknown option");
    }
  }
  if (optind != argc) usage("no arguments beyond the options");
  if (!root || !data || !engine || !api || !control_path || !console) usage("--root, --data, --engine, --api, --control and --console are required");
  if (cpus < 1 || cpus > 16 || mem < 512) usage("--cpus 1..16 and --memory of at least 512 MiB");
  if (strlen(api) >= sizeof(((struct sockaddr_un *)0)->sun_path) ||
      strlen(control_path) >= sizeof(((struct sockaddr_un *)0)->sun_path))
    usage("a socket path is too long");

  int lock = open(data, O_RDWR);
  if (lock < 0) die("open the data disk", -errno);
  if (flock(lock, LOCK_EX | LOCK_NB) != 0) {
    fprintf(stderr, "yce-machine-launch: the data disk %s is in use by another engine machine\n", data);
    return 3;
  }

  // Signals are taken by one thread only, also in the threads libkrun starts (they inherit this mask).
  static sigset_t set;
  sigemptyset(&set);
  sigaddset(&set, SIGTERM);
  sigaddset(&set, SIGINT);
  sigaddset(&set, SIGHUP);
  pthread_sigmask(SIG_BLOCK, &set, NULL);
  signal(SIGPIPE, SIG_IGN);

  int err;
  if ((err = krun_set_log_level(1))) die("set_log_level", err);
  int ctx = krun_create_ctx();
  if (ctx < 0) die("create_ctx", ctx);
  if ((err = krun_set_vm_config(ctx, cpus, mem))) die("set_vm_config", err);
  if ((err = krun_add_disk3(ctx, "root", root, KRUN_DISK_FORMAT_RAW, true, false, KRUN_SYNC_RELAXED))) die("add_disk root", err);
  if ((err = krun_add_disk3(ctx, "data", data, KRUN_DISK_FORMAT_RAW, false, false, KRUN_SYNC_FULL))) die("add_disk data", err);
  if ((err = krun_set_root_disk_remount(ctx, "/dev/vda", "ext4", "ro"))) die("set_root_disk_remount", err);
  if ((err = krun_add_virtiofs3(ctx, "engine", engine, 0, true))) die("add_virtiofs engine", err);
  if (out && (err = krun_add_virtiofs3(ctx, "out", out, 0, false))) die("add_virtiofs out", err);
  if ((err = krun_disable_implicit_vsock(ctx))) die("disable_implicit_vsock", err);
  if ((err = krun_add_vsock(ctx, 0))) die("add_vsock", err);
  if ((err = krun_add_vsock_port2(ctx, API_PORT, api, true))) die("add_vsock_port2 api", err);
  if ((err = krun_add_vsock_port2(ctx, CONTROL_PORT, control_path, true))) die("add_vsock_port2 control", err);
  for (int i = 0; i < nservices; i++) {
    char *path = strchr(services[i], ':');
    if (!path) usage("--host-service wants <port>:<socket>");
    *path++ = 0;
    if ((err = krun_add_vsock_port2(ctx, atoi(services[i]), path, false))) die("add_vsock_port2 host-service", err);
  }
  if (net) {
    uint8_t m[6] = {0x5a, 0x94, 0xef, 0xe4, 0x0c, 0x01};
    // No offloads: vmnet-helper offers them only with --enable-tso and --enable-checksum-offload.
#ifdef __APPLE__
    if ((err = krun_add_net_unixgram(ctx, net, -1, m, 0, NET_FLAG_DHCP_CLIENT))) die("add_net_unixgram", err);
#else
    if ((err = krun_add_net_unixstream(ctx, net, -1, m, 0, NET_FLAG_DHCP_CLIENT))) die("add_net_unixstream", err);
#endif
  }
  if ((err = krun_set_balloon_free_page_reporting_mode(ctx, KRUN_FREE_PAGE_REPORTING_MODE_REPLACE))) die("balloon mode", err);
  const char *rlimits[] = {GUEST_LINUX_RLIMIT_NOFILE "=65536:65536", NULL};
  if ((err = krun_set_rlimits(ctx, rlimits))) die("set_rlimits", err);
  if ((err = krun_set_console_output(ctx, console))) die("set_console_output", err);
  if ((err = krun_set_workdir(ctx, "/"))) die("set_workdir", err);
  bool now_given = false;
  for (int i = 0; i < nenvs; i++) now_given = now_given || strncmp(envs[i], "YCE_NOW=", 8) == 0;
  char now[32];
  snprintf(now, sizeof now, "YCE_NOW=%lld", (long long)time(NULL));
  if (!now_given) envs[nenvs++] = now;
  const char *args[] = {NULL};
  if ((err = krun_set_exec(ctx, "/vm/init.sh", args, envs))) die("set_exec", err);

  pthread_t t;
  if ((err = pthread_create(&t, NULL, wait_signal, &set))) die("pthread_create", -err);
  if (stdin_watch && (err = pthread_create(&t, NULL, watch_stdin, NULL))) die("pthread_create", -err);
  err = krun_start_enter(ctx);
  die("start_enter", err);
}
