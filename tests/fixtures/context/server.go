package server

import "fmt"

type RequestRouter struct {
	routes map[string]string
}

func NewRouter() *RequestRouter {
	return &RequestRouter{}
}

func (r *RequestRouter) HandleRequest(path string) string {
	return lookupRoute(path)
}

func lookupRoute(path string) string {
	fmt.Println(path)
	return path
}
