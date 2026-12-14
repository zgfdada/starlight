package main

import "syscall"

// A concurrent file replacement must not leave the helper blocked on a FIFO.
const safeOpen = syscall.O_NONBLOCK
