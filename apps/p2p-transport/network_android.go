package main

/*
#cgo LDFLAGS: -landroid
#include <android/multinetwork.h>
*/
import "C"

import (
	"os"
	"strconv"
)

// The WebView host binds its own process to AppNetwork's selected physical
// network. After exec, bind this process before DNS, STUN or ICE opens a socket.
func init() {
	handle, err := strconv.ParseUint(os.Getenv("BABAGAN_ANDROID_NETWORK_HANDLE"), 10, 64)
	if err != nil || handle == 0 || C.android_setprocnetwork(C.net_handle_t(handle)) != 0 {
		os.Exit(78)
	}
}
